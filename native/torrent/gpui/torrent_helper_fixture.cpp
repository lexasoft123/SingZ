#include <libtorrent/bencode.hpp>
#include <libtorrent/create_torrent.hpp>
#include <libtorrent/session.hpp>
#include <libtorrent/settings_pack.hpp>
#include <libtorrent/torrent_info.hpp>

#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <random>
#include <stdexcept>
#include <string>

namespace {
namespace fs = std::filesystem;
namespace lt = libtorrent;
constexpr std::int64_t MiB = 1024 * 1024;
constexpr std::int64_t secondSize = MiB / 2;

void writeFile(fs::path const &path, std::string const &contents,
               std::int64_t size) {
  std::ofstream out(path, std::ios::binary);
  out.exceptions(std::ios::failbit | std::ios::badbit);
  while (size > 0) {
    auto written = std::min<std::int64_t>(size, contents.size());
    out.write(contents.data(), written);
    size -= written;
  }
}

void seed(fs::path const &root, int mebibytes, int kibibytesPerSecond, bool wave) {
  auto seedRoot = root / "seed";
  fs::create_directories(seedRoot / "album");
  auto size = mebibytes * MiB;
  std::int64_t other = secondSize;
  std::string first = wave ? "album/first.wav" : "album/first.flac";
  std::string second = wave ? "album/second.wav" : "album/second.flac";
  if (wave) {
    size = fs::file_size(seedRoot / first);
    other = fs::file_size(seedRoot / second);
    if (size <= 44 || other <= 44 || size > 512 * MiB || other > 512 * MiB)
      throw std::runtime_error("Invalid loopback WAV fixture length");
  } else {
    std::string chunk(MiB, '\0');
    std::mt19937 random(251);
    for (auto &value : chunk)
      value = static_cast<char>(random() & 255);
    writeFile(seedRoot / first, chunk, size);
    writeFile(seedRoot / second, std::string(secondSize, 'B'), secondSize);
  }

  lt::file_storage files;
  files.add_file(first, size);
  files.add_file(second, other);
  lt::create_torrent maker(files, mebibytes >= 1024 ? MiB : 32 * 1024,
                           lt::create_torrent::v1_only);
  lt::set_piece_hashes(maker, seedRoot.string());
  auto bytes = maker.generate_buf();
  writeFile(root / "album.torrent", std::string(bytes.begin(), bytes.end()), bytes.size());

  lt::settings_pack settings;
  settings.set_str(lt::settings_pack::listen_interfaces, "127.0.0.1:0");
  settings.set_bool(lt::settings_pack::enable_dht, false);
  settings.set_bool(lt::settings_pack::enable_lsd, false);
  settings.set_bool(lt::settings_pack::enable_upnp, false);
  settings.set_bool(lt::settings_pack::enable_natpmp, false);
  settings.set_bool(lt::settings_pack::enable_incoming_utp, false);
  settings.set_int(lt::settings_pack::upload_rate_limit, kibibytesPerSecond * 1024);
  lt::session seeder(settings);
  if (wave && kibibytesPerSecond > 0) {
    // The local peer class otherwise bypasses the session-wide limit. Keep
    // playback fixtures in flight long enough to pause and restart the app.
    auto local = seeder.get_peer_class(lt::session_handle::local_peer_class_id);
    local.upload_limit = kibibytesPerSecond * 1024;
    seeder.set_peer_class(lt::session_handle::local_peer_class_id, local);
  }
  lt::add_torrent_params params;
  params.ti = std::make_shared<lt::torrent_info>(
      lt::span<char const>(bytes.data(), bytes.size()), lt::from_span);
  params.save_path = seedRoot.string();
  params.flags |= lt::torrent_flags::seed_mode;
  seeder.add_torrent(params);
  if (!seeder.listen_port())
    throw std::runtime_error("Loopback fixture failed to bind");
  std::cout << seeder.listen_port() << std::endl;
  std::string unused;
  std::getline(std::cin, unused); // Parent closes the pipe when finished.
}

void legacy(fs::path const &root) {
  fs::create_directories(root);
  lt::entry job;
  job["release"] = "12345";
  job["name"] = "first.flac";
  job["index"] = std::int64_t(0);
  job["size"] = MiB;
  job["state"] = "downloading";
  job["done"] = std::int64_t(0);
  job["error"] = "";
  std::string record;
  lt::bencode(std::back_inserter(record), job);
  writeFile(root / "job.bencode", record, record.size());
}
} // namespace

int main(int argc, char **argv) {
  try {
    if (argc == 3 && std::string(argv[1]) == "legacy") {
      legacy(fs::u8path(argv[2]));
      return 0;
    }
    if (argc == 5 && (std::string(argv[1]) == "seed" || std::string(argv[1]) == "seed-wave")) {
      auto mebibytes = std::stoi(argv[3]);
      auto kibibytesPerSecond = std::stoi(argv[4]);
      if (mebibytes <= 0 || mebibytes > 5120 || kibibytesPerSecond < 0 ||
          kibibytesPerSecond > 65536)
        return 2;
      seed(fs::u8path(argv[2]), mebibytes, kibibytesPerSecond, std::string(argv[1]) == "seed-wave");
      return 0;
    }
  } catch (std::exception const &error) {
    std::cerr << error.what() << '\n';
    return 1;
  }
  return 2;
}
