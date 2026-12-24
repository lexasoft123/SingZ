#include "torrent_engine.h"

#include <boost/json/src.hpp>
#include <openssl/evp.h>

#include <algorithm>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <initializer_list>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <windows.h>
#else
#include <csignal>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#ifdef SINGZ_TORRENT_TESTS
extern "C" void singz_torrent_test_connect(const char *root, int port);
#endif

namespace {
namespace fs = std::filesystem;
namespace json = boost::json;
constexpr std::size_t KiB = 1024;
constexpr std::size_t MiB = KiB * KiB;
constexpr std::size_t requestLimit = 64 * KiB;
constexpr std::size_t replyLimit = MiB;
constexpr std::size_t metadataFrameLimit = 24 * MiB;
constexpr std::size_t metadataLimit = 16 * MiB;
constexpr std::string_view commands[] = {
    "hello", "inspect", "start", "queue", "status", "pause", "resume", "cancel",
    "remove", "consume", "shutdown",
#ifdef SINGZ_TORRENT_TESTS
    "test-connect",
#endif
};

struct Failure {
  const char *code;
  const char *message;
};

struct EngineFailure {
  json::string message;
};

[[noreturn]] void invalidRoot() {
  throw Failure{"invalid-root", "Torrent storage must be a private absolute directory without links"};
}

bool linkLike(fs::path const &path, fs::file_status status) {
#ifdef _WIN32
  DWORD attributes = GetFileAttributesW(path.c_str());
  if (attributes == INVALID_FILE_ATTRIBUTES)
    invalidRoot();
  return fs::is_symlink(status) || (attributes & FILE_ATTRIBUTE_REPARSE_POINT);
#else
  (void)path;
  return fs::is_symlink(status);
#endif
}

fs::path prepareRoot(fs::path const &root) {
  if (!root.is_absolute() || root.relative_path().empty())
    invalidRoot();
#ifdef _WIN32
  auto drive = root.root_name().native();
  // Only local drive paths. Device paths and UNC shares have different lookup
  // and locking rules, and opening them can contact another machine.
  if (drive.size() != 2 || drive.back() != L':' ||
      GetDriveTypeW(root.root_path().c_str()) != DRIVE_FIXED)
    invalidRoot();
#endif
  for (auto const &part : root.relative_path()) {
    if (part.empty() || part == "." || part == "..")
      invalidRoot();
#ifdef _WIN32
    auto const &name = part.native();
    if (name.find_first_of(L"<>:\"/\\|?*") != std::wstring::npos ||
        name.back() == L' ' || name.back() == L'.')
      invalidRoot();
#endif
  }
  auto current = root.root_path();
  for (auto const &part : root.relative_path()) {
    current /= part;
    std::error_code error;
    auto status = fs::symlink_status(current, error);
    if (status.type() == fs::file_type::not_found) {
#ifdef _WIN32
      if (!CreateDirectoryW(current.c_str(), nullptr) &&
          GetLastError() != ERROR_ALREADY_EXISTS)
        invalidRoot();
#else
      if (mkdir(current.c_str(), S_IRWXU) == -1 && errno != EEXIST)
        invalidRoot();
#endif
      status = fs::symlink_status(current, error);
    }
    if (error || linkLike(current, status) || !fs::is_directory(status))
      invalidRoot();
  }
#ifndef _WIN32
  // Check and tighten the root on an opened descriptor. The engine can then
  // use its usual path-based API inside the app-owned directory.
  int directory = open(current.c_str(), O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (directory < 0)
    invalidRoot();
  struct stat info {};
  bool privateRoot = fstat(directory, &info) == 0 && info.st_uid == geteuid() &&
                     fchmod(directory, S_IRWXU) == 0;
  close(directory);
  if (!privateRoot)
    invalidRoot();
#endif
  return current;
}

class RootLock {
public:
  ~RootLock() {
#ifdef _WIN32
    if (file_ != INVALID_HANDLE_VALUE)
      CloseHandle(file_);
#else
    if (file_ >= 0)
      close(file_);
#endif
  }
  RootLock() = default;
  RootLock(RootLock const &) = delete;
  RootLock &operator=(RootLock const &) = delete;

  void acquire(fs::path const &root) {
    auto path = root / "engine.lock";
#ifdef _WIN32
    file_ = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE,
                        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS,
                        FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    BY_HANDLE_FILE_INFORMATION info {};
    if (file_ == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(file_, &info) ||
        GetFileType(file_) != FILE_TYPE_DISK || info.nNumberOfLinks != 1 ||
        (info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT)))
      invalidRoot();
    OVERLAPPED range {};
    if (LockFileEx(file_, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
                   0, 1, 0, &range))
      return;
    if (GetLastError() != ERROR_LOCK_VIOLATION)
      invalidRoot();
#else
    file_ = open(path.c_str(), O_RDWR | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC,
                 S_IRUSR | S_IWUSR);
    struct stat info {};
    if (file_ < 0 || fstat(file_, &info) != 0 || !S_ISREG(info.st_mode) ||
        info.st_nlink != 1 || info.st_uid != geteuid())
      invalidRoot();
    if (flock(file_, LOCK_EX | LOCK_NB) == 0)
      return;
    if (errno != EWOULDBLOCK)
      invalidRoot();
#endif
    throw Failure{"root-busy", "Another torrent helper owns this storage directory"};
  }

private:
#ifdef _WIN32
  HANDLE file_ = INVALID_HANDLE_VALUE;
#else
  int file_ = -1;
#endif
};

void checkStoredFiles(fs::path const &root) {
  // The unchanged engine assumes private storage. Reject inherited links,
  // including temporary write targets and aliases of regular files, before
  // the engine can read, truncate or remove anything beneath this root.
  for (auto const &entry : fs::recursive_directory_iterator(root)) {
    auto status = entry.symlink_status();
    if (linkLike(entry.path(), status))
      invalidRoot();
    if (fs::is_directory(status))
      continue;
    if (!fs::is_regular_file(status) || fs::hard_link_count(entry.path()) != 1)
      invalidRoot();
  }
}

std::string asString(json::value const *value) {
  if (!value || !value->is_string())
    throw Failure{"invalid-request", "Expected a string field"};
  auto const &str = value->as_string();
  return {str.data(), str.size()};
}

bool unsignedNumber(json::value const *value, std::uint64_t &result) {
  if (value && value->is_uint64()) {
    result = value->as_uint64();
    return true;
  }
  if (value && value->is_int64() && value->as_int64() >= 0) {
    result = static_cast<std::uint64_t>(value->as_int64());
    return true;
  }
  return false;
}

void fields(json::object const &request,
            std::initializer_list<std::string_view> extra = {}) {
  for (auto const &field : request) {
    auto name = field.key();
    if (name != "v" && name != "id" && name != "op" &&
        std::find(extra.begin(), extra.end(), name) == extra.end())
      throw Failure{"invalid-request", "Unexpected request field"};
  }
}

std::string releaseId(json::object const &request) {
  auto release = asString(request.if_contains("release"));
  if (release.empty() || release.size() > 12 || release.front() == '0' ||
      !std::all_of(release.begin(), release.end(),
                   [](char value) { return value >= '0' && value <= '9'; }))
    throw Failure{"invalid-request", "Invalid release identifier"};
  return release;
}

int fileIndex(json::object const &request) {
  std::uint64_t index = 0;
  if (!unsignedNumber(request.if_contains("index"), index) || index >= 25000)
    throw Failure{"invalid-request", "Invalid file index"};
  return static_cast<int>(index);
}

bool base64Digit(unsigned char c) {
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
         (c >= '0' && c <= '9') || c == '+' || c == '/';
}

std::vector<unsigned char> decodeMetadata(json::value const *field) {
  if (!field || !field->is_string())
    throw Failure{"invalid-request", "Expected base64 torrent metadata"};
  auto const &encoded = field->as_string();
  if (encoded.empty() || encoded.size() % 4 != 0)
    throw Failure{"invalid-metadata", "Invalid base64 torrent metadata"};
  auto padding = encoded.ends_with("==") ? 2 : encoded.ends_with("=") ? 1 : 0;
  auto decodedSize = encoded.size() / 4 * 3 - padding;
  if (decodedSize > metadataLimit)
    throw Failure{"frame-too-large", "Decoded torrent metadata exceeds 16 MiB"};
  if (!std::all_of(encoded.begin(), encoded.end() - padding, base64Digit))
    throw Failure{"invalid-metadata", "Invalid base64 torrent metadata"};
  std::vector<unsigned char> decoded(decodedSize + padding);
  auto count = EVP_DecodeBlock(decoded.data(),
                               reinterpret_cast<unsigned char const *>(encoded.data()),
                               static_cast<int>(encoded.size()));
  if (count != static_cast<int>(decoded.size()) || decoded.front() != 'd')
    throw Failure{"invalid-metadata", "Invalid base64 torrent metadata"};
  decoded.resize(decodedSize);
  return decoded;
}

enum class Frame { line, oversized, incomplete, closed };
Frame readFrame(std::string &line) {
  line.clear();
  bool oversized = false;
  for (int c; (c = std::getc(stdin)) != EOF;) {
    if (c == '\n')
      return oversized ? Frame::oversized : Frame::line;
    if (line.size() == metadataFrameLimit)
      oversized = true;
    else
      line.push_back(static_cast<char>(c));
  }
  return line.empty() ? Frame::closed : Frame::incomplete;
}

json::object errorReply(std::uint64_t id, const char *code, json::string message) {
  return {{"v", 1}, {"id", id}, {"ok", false},
          {"error", {{"code", code}, {"message", std::move(message)}}}};
}

json::object successReply(std::uint64_t id, json::value data) {
  return {{"v", 1}, {"id", id}, {"ok", true}, {"data", std::move(data)}};
}

bool writeReply(json::object const &reply, std::uint64_t id) {
  auto line = json::serialize(reply);
  if (line.size() > replyLimit)
    line = json::serialize(errorReply(id, "frame-too-large",
                                     "Torrent reply exceeds 1 MiB"));
  return std::fwrite(line.data(), 1, line.size(), stdout) == line.size() &&
         std::fputc('\n', stdout) != EOF && std::fflush(stdout) == 0;
}

json::object parseRequest(std::string const &line, json::static_resource &arena) {
  auto first = line.find_first_not_of(" \t\r");
  if (first == std::string::npos || line[first] != '{')
    throw Failure{"invalid-request", "Expected a UTF-8 JSON object"};
  try {
    json::parse_options options;
    options.max_depth = 1;
    json::parser parser(&arena, options);
    parser.reset(&arena);
    boost::system::error_code error;
    parser.write(line, error);
    if (error)
      throw Failure{"invalid-request", "Expected a UTF-8 JSON object"};
    auto parsed = parser.release();
    return std::move(parsed.as_object());
  } catch (std::bad_alloc const &) {
    throw Failure{"invalid-request", "Torrent request is too complex"};
  }
}

class Engine {
public:
  explicit Engine(fs::path root) : givenRoot_(std::move(root)) {}
  ~Engine() { shutdown(); }

  json::value command(std::string const &op, json::object const &request) {
    if (op == "hello") {
      fields(request);
      if (!root_.empty())
        throw Failure{"invalid-request", "Hello has already completed"};
      try {
        auto root = prepareRoot(givenRoot_);
        lock_.acquire(root);
        checkStoredFiles(root);
        root_ = root.u8string();
      } catch (fs::filesystem_error const &) {
        invalidRoot();
      }
      json::array supported;
      for (auto name : commands)
        supported.emplace_back(name);
      return json::object{{"protocol", 1},
                          {"sourceStamp", singz_torrent_source_stamp()},
                          {"commands", std::move(supported)}};
    }
    if (root_.empty())
      throw Failure{"hello-required", "Send hello before using the torrent helper"};
    std::string release;
    int index = -1;
    std::vector<unsigned char> metadata;
    if (op == "inspect") {
      fields(request, {"release", "metadata"});
      release = releaseId(request);
      metadata = decodeMetadata(request.if_contains("metadata"));
    } else if (op == "start" || op == "remove" || op == "consume" ||
               (op == "cancel" && (request.contains("release") || request.contains("index")))) {
      fields(request, {"release", "index"});
      release = releaseId(request);
      index = fileIndex(request);
#ifdef SINGZ_TORRENT_TESTS
    } else if (op == "test-connect") {
      fields(request, {"port"});
      std::uint64_t port = 0;
      if (!unsignedNumber(request.if_contains("port"), port) || port < 1 || port > 65535)
        throw Failure{"invalid-request", "Invalid loopback peer port"};
      try {
        singz_torrent_test_connect(root_.c_str(), static_cast<int>(port));
      } catch (...) {
        throw Failure{"engine", "Start a torrent before connecting the loopback peer"};
      }
      return json::object{};
#endif
    } else {
      fields(request);
    }
    if (op == "shutdown") {
      shutdown();
      return json::object{};
    }
    auto result = std::unique_ptr<char, decltype(&singz_torrent_free)>(
        singz_torrent_call(root_.c_str(), op.c_str(), release.c_str(), index,
                           metadata.data(), metadata.size()), singz_torrent_free);
    if (!result)
      throw Failure{"engine", "Torrent engine returned no result"};
    if (std::char_traits<char>::length(result.get()) > replyLimit)
      throw Failure{"frame-too-large", "Torrent reply exceeds 1 MiB"};
    boost::system::error_code error;
    auto response = json::parse(result.get(), error);
    if (error || !response.is_object())
      throw Failure{"engine", "Torrent engine returned an invalid result"};
    auto &object = response.as_object();
    if (!object.at("ok").as_bool())
      throw EngineFailure{std::move(object.at("error").as_string())};
    return std::move(object.at("data"));
  }

private:
  void shutdown() {
    if (!root_.empty() && !stopped_) {
      singz_torrent_shutdown(root_.c_str());
      stopped_ = true;
    }
  }

  fs::path givenRoot_;
  RootLock lock_;
  std::string root_;
  bool stopped_ = false;
};

int serve(fs::path root) {
  Engine engine(std::move(root));
  std::string line;
  for (;;) {
    auto frame = readFrame(line);
    if (frame == Frame::closed)
      return std::ferror(stdin) ? 1 : 0;
    std::uint64_t id = 0;
    json::object reply;
    bool stop = frame == Frame::incomplete;
    int exitCode = 0;
    try {
      if (frame == Frame::oversized)
        throw Failure{"frame-too-large", "Torrent request exceeds 24 MiB"};
      if (frame == Frame::incomplete)
        throw Failure{"invalid-request", "Expected a newline after the torrent request"};
      // The op may appear anywhere in a JSON object. Parse within a shared
      // scratch and object budget before applying the smaller non-inspect cap.
      auto storageSize = 2 * line.size() + 4 * KiB;
      std::unique_ptr<unsigned char[]> storage(new unsigned char[storageSize]);
      json::static_resource arena(storage.get(), storageSize);
      auto request = parseRequest(line, arena);
      if (!unsignedNumber(request.if_contains("id"), id))
        throw Failure{"invalid-request", "Expected an unsigned request ID"};
      std::uint64_t version = 0;
      if (!unsignedNumber(request.if_contains("v"), version) || version != 1)
        throw Failure{"version-mismatch", "The torrent helper speaks protocol version 1"};
      auto op = asString(request.if_contains("op"));
      if (op != "inspect" && line.size() > requestLimit)
        throw Failure{"frame-too-large", "Torrent request exceeds 64 KiB"};
      if (std::find(std::begin(commands), std::end(commands), op) == std::end(commands))
        throw Failure{"unknown-operation", "Unknown torrent operation"};
      reply = successReply(id, engine.command(op, request));
      stop = op == "shutdown";
    } catch (Failure const &failure) {
      reply = errorReply(id, failure.code, failure.message);
      if (std::string_view(failure.code) == "root-busy" ||
          std::string_view(failure.code) == "invalid-root") {
        stop = true;
        exitCode = 1;
      }
    } catch (EngineFailure &failure) {
      reply = errorReply(id, "engine", std::move(failure.message));
    } catch (std::exception const &) {
      reply = errorReply(id, "engine", "Torrent operation failed");
    }
    if (line.capacity() > 2 * requestLimit)
      std::string().swap(line);
    if (!writeReply(reply, id))
      return 1;
    if (stop)
      return exitCode;
  }
}
} // namespace

#ifdef _WIN32
int wmain(int argc, wchar_t **argv) {
  if (argc != 3 || std::wstring_view(argv[1]) != L"--root")
    return 2;
  if (_setmode(_fileno(stdin), _O_BINARY) < 0 ||
      _setmode(_fileno(stdout), _O_BINARY) < 0)
    return 1;
#else
int main(int argc, char **argv) {
  if (argc != 3 || std::string_view(argv[1]) != "--root")
    return 2;
  std::signal(SIGPIPE, SIG_IGN);
#endif
  return serve(fs::path(argv[2]));
}
