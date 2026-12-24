#include "site_windows_policy.h"
#include "site_wait.h"

#include <WebView2EnvironmentOptions.h>
#include <wrl.h>
#include <boost/json/src.hpp>
#include <wincrypt.h>

#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <condition_variable>
#include <filesystem>
#include <fcntl.h>
#include <functional>
#include <io.h>
#include <memory>
#include <mutex>
#include <optional>
#include <thread>

namespace {
namespace fs = std::filesystem;
namespace json = boost::json;
using namespace singz::site;
using Microsoft::WRL::Callback;
using Microsoft::WRL::ComPtr;
using Microsoft::WRL::Make;

constexpr UINT inputMessage = WM_APP + 1;
constexpr UINT completionMessage = WM_APP + 2;
constexpr UINT_PTR requestTimer = 1;
constexpr UINT_PTR siteTimer = 2;
constexpr UINT_PTR shutdownTimer = 3;

using Failure = SiteFailure;

constexpr Failure unavailable{"unavailable", "Could not start the site browser"};
constexpr Failure noRuntime{"webview2-missing", "Install Microsoft Edge WebView2 Runtime to use song downloads"};
constexpr Failure cancelled{"cancelled", "The site request was cancelled"};
constexpr Failure blocked{"blocked-response", "The site response was blocked"};
constexpr Failure blockedOrigin{"blocked-origin", "The site redirected to a blocked destination"};
constexpr Failure loadFailed{"load-failed", "Could not load the site"};
constexpr Failure metadataFailed{"metadata-failed", "The site did not return valid torrent metadata"};
constexpr Failure logoutFailed{"logout-failed", "Could not clear the site session"};

void reply(uint64_t id, json::object data = {}, std::optional<Failure> error = {},
           size_t limit = replyLimit) {
  json::object frame{{"v", 1}, {"id", id}, {"ok", !error}};
  if (error)
    frame["error"] = json::object{{"code", error->code}, {"message", error->message}};
  else
    frame["data"] = std::move(data);
  const auto line = json::serialize(frame);
  if (line.size() > limit)
    return reply(id, {}, Failure{"frame-too-large", "The site helper reply exceeds its size limit"});
  if (std::fwrite(line.data(), 1, line.size(), stdout) != line.size() ||
      std::fputc('\n', stdout) == EOF || std::fflush(stdout) != 0)
    std::exit(1);
}

std::string_view string(const json::value *value) {
  if (!value || !value->is_string())
    return {};
  const auto &text = value->as_string();
  return {text.data(), text.size()};
}

bool unsignedNumber(const json::value *value, uint64_t &number) {
  if (!value)
    return false;
  if (value->is_uint64()) {
    number = value->as_uint64();
    return true;
  }
  if (!value->is_int64() || value->as_int64() < 0)
    return false;
  number = static_cast<uint64_t>(value->as_int64());
  return true;
}

json::value parse(std::string_view input) {
  boost::system::error_code error;
  auto value = json::parse(input, error);
  return error ? json::value{} : std::move(value);
}

const json::object *object(const json::value *value) {
  return value ? value->if_object() : nullptr;
}

bool isTrue(const json::value *value) {
  return value && value->is_bool() && value->as_bool();
}

double now() { return static_cast<double>(GetTickCount64()) / 1000.0; }

struct CoString {
  LPWSTR value = nullptr;
  ~CoString() { CoTaskMemFree(value); }
  std::string utf8() const { return value ? toUtf8(value) : std::string{}; }
};

bool ordinaryDirectory(const fs::path &path) {
  const DWORD attributes = GetFileAttributesW(path.c_str());
  return attributes != INVALID_FILE_ATTRIBUTES && (attributes & FILE_ATTRIBUTE_DIRECTORY) &&
         !(attributes & FILE_ATTRIBUTE_REPARSE_POINT);
}

bool prepareRoot(const fs::path &root) {
  const auto drive = root.root_name().native();
  if (!root.is_absolute() || root.relative_path().empty() || drive.size() != 2 || drive.back() != L':' ||
      GetDriveTypeW(root.root_path().c_str()) != DRIVE_FIXED)
    return false;
  for (const auto &part : root.relative_path()) {
    const auto &name = part.native();
    if (name.empty() || name.back() == L'.' || name.back() == L' ' ||
        name.find_first_of(L"<>:\"/\\|?*") != std::wstring::npos)
      return false;
  }
  auto current = root.root_path();
  for (const auto &part : root.relative_path()) {
    current /= part;
    if (!CreateDirectoryW(current.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS)
      return false;
    if (!ordinaryDirectory(current))
      return false;
  }
  return true;
}

struct ProfileLock {
  HANDLE handle = INVALID_HANDLE_VALUE;
  ~ProfileLock() {
    if (handle != INVALID_HANDLE_VALUE)
      CloseHandle(handle);
  }

  bool acquire(const fs::path &path) {
    handle = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
                         FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    BY_HANDLE_FILE_INFORMATION info{};
    return handle != INVALID_HANDLE_VALUE && GetFileType(handle) == FILE_TYPE_DISK &&
           GetFileInformationByHandle(handle, &info) && info.nNumberOfLinks == 1 &&
           !(info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
  }
};

struct Input {
  std::string line;
  bool excess = false;
  bool eof = false;
};

struct Inbox {
  std::mutex mutex;
  std::condition_variable changed;
  std::optional<Input> input;
  bool stopped = false;
};

void readRequests(HWND window, std::shared_ptr<Inbox> inbox) {
  for (;;) {
    Input input;
    int ch;
    while ((ch = std::getc(stdin)) != EOF && ch != '\n') {
      if (input.line.size() == requestLimit)
        input.excess = true;
      else
        input.line.push_back(static_cast<char>(ch));
    }
    input.eof = ch == EOF && input.line.empty();
    if (ch == EOF)
      input.line.clear();
    std::unique_lock lock(inbox->mutex);
    inbox->input = std::move(input);
    // Posted messages never re-enter a WebView2 callback through a synchronous
    // window message. The acknowledgement bounds the queue to one frame.
    if (!PostMessageW(window, inputMessage, 0, 0))
      return;
    inbox->changed.wait(lock, [&] { return inbox->stopped || !inbox->input; });
    if (inbox->stopped)
      return;
  }
}

struct Pending {
  uint64_t id;
  std::string op;
  std::string url;
  std::string release;
  SiteMode mode = SiteMode::Request;
  std::wstring title;
};

struct Completion {
  uint64_t id;
  bool metadata;
  json::object data;
  std::optional<Failure> error;
};

class Site {
 public:
  Site(fs::path folder, std::string origin, std::string challenge, bool fixture,
       bool visibleWindow, bool missingRuntime)
      : folder_(std::move(folder)), origin_(std::move(origin)), challenge_(std::move(challenge)),
        fixture_(fixture), visibleWindow_(visibleWindow), missingRuntime_(missingRuntime) {}

  int run() {
    WNDCLASSW cls{};
    cls.hInstance = GetModuleHandleW(nullptr);
    cls.lpfnWndProc = windowProc;
    cls.lpszClassName = L"SingZSite";
    cls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    if (!RegisterClassW(&cls))
      return 1;
    window_ = CreateWindowExW(WS_EX_TOOLWINDOW, cls.lpszClassName, L"Sign in to RuTracker",
                              WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 900, 740,
                              nullptr, nullptr, cls.hInstance, this);
    if (!window_)
      return 1;
    std::thread reader(readRequests, window_, inbox_);
    MSG message{};
    BOOL result;
    while ((result = GetMessageW(&message, nullptr, 0, 0)) > 0) {
      TranslateMessage(&message);
      DispatchMessageW(&message);
    }
    DestroyWindow(window_);
    environment_.Reset();
    if (result < 0)
      reader.detach();
    else
      reader.join();
    return result < 0 ? 1 : 0;
  }

 private:
  static LRESULT CALLBACK windowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (message == WM_NCCREATE) {
      auto *create = reinterpret_cast<CREATESTRUCTW *>(lParam);
      SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(create->lpCreateParams));
    }
    auto *site = reinterpret_cast<Site *>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (site) {
      switch (message) {
        case inputMessage:
          site->receiveInput();
          return 0;
        case completionMessage:
          site->complete();
          return 0;
        case WM_CLOSE:
          if (site->pending_ && site->pending_->op == "connect" && !site->completion_) {
            site->wait_.closeSheet();
            site->drive();
          }
          return 0;
        case WM_SIZE:
          site->resize();
          return 0;
        case WM_TIMER:
          site->checkDeadline(wParam);
          return 0;
      }
    }
    return DefWindowProcW(window, message, wParam, lParam);
  }

  void resize() {
    if (controller_) {
      RECT bounds{};
      GetClientRect(window_, &bounds);
      controller_->put_Bounds(bounds);
    }
  }

  bool current(uint64_t generation) const {
    return pending_.has_value() && !completion_ && generation_ == generation;
  }

  void finish(json::object data = {}, std::optional<Failure> error = {}) {
    if (!pending_ || completion_)
      return;
    ++generation_;
    completion_ = Completion{pending_->id, pending_->op == "metadata", std::move(data), error};
    // Close after the WebView2 callback unwinds, including when a browser
    // operation completes synchronously from the point of view of the client.
    if (!PostMessageW(window_, completionMessage, 0, 0))
      std::exit(1);
  }

  void complete() {
    if (!completion_)
      return;
    auto completed = std::move(*completion_);
    completion_.reset();
    pending_.reset();
    if (completed.error) {
      const std::string_view code = completed.error->code;
      if (code == cancelled.code || code == "timeout" || code == unreachable.code ||
          code == challengeNeeded.code || code == checkNotFinished.code)
        stopLoad();
    }
    KillTimer(window_, requestTimer);
    KillTimer(window_, siteTimer);
    wait_.reset();
    navigationUrl_.clear();
    expectedURL_.clear();
    bodyContext_ = 0;
    ShowWindow(window_, SW_HIDE);
    if (controller_)
      controller_->put_IsVisible(FALSE);
    if (completed.error && std::string_view(completed.error->code) == unavailable.code)
      closeView();
    reply(completed.id, std::move(completed.data), completed.error,
          completed.metadata && !completed.error ? metadataFrameLimit : replyLimit);
  }

  void fail(Failure error) { finish({}, error); }

  void closeView() {
    fetchEvents_.Reset();
    topFrame_.clear();
    context_ = 0;
    navigation_ = 0;
    documentCommitted_ = false;
    view_.Reset();
    auto closed = std::move(controller_);
    if (closed)
      closed->Close();
  }

  void stop() {
    fail(cancelled);
    complete();
    stopped_ = true;
    closeView();
    if (!browser_ || !SetTimer(window_, shutdownTimer, 3500, nullptr))
      PostQuitMessage(0);
  }

  void checkDeadline(WPARAM timer) {
    if (timer == shutdownTimer) {
      KillTimer(window_, shutdownTimer);
      PostQuitMessage(0);
      return;
    }
    if (!pending_ || completion_)
      return;
    if (timer == siteTimer)
      return drive();
    if (timer == requestTimer && requestDeadline_ && GetTickCount64() >= requestDeadline_)
      fail({"timeout", "The site did not answer in time"});
  }

  void receiveInput() {
    std::optional<Input> input;
    {
      std::lock_guard lock(inbox_->mutex);
      if (!inbox_->input)
        return;
      input = std::move(inbox_->input);
    }
    handleInput(*input);
    {
      std::lock_guard lock(inbox_->mutex);
      inbox_->input.reset();
      inbox_->stopped = stopped_;
    }
    inbox_->changed.notify_one();
  }

  void handleInput(const Input &input) {
    if (stopped_)
      return;
    if (input.eof)
      return stop();
    if (input.excess)
      return reply(0, {}, Failure{"frame-too-large", "The site request exceeds 64 KiB"});
    auto parsed = parse(input.line);
    auto *request = parsed.if_object();
    uint64_t id = 0, version = 0;
    if (!request || !unsignedNumber(request->if_contains("id"), id))
      return reply(0, {}, Failure{"invalid-request", "Expected a JSON request with an unsigned ID"});
    if (!unsignedNumber(request->if_contains("v"), version) || version != 1)
      return reply(id, {}, Failure{"version-mismatch", "The site helper speaks protocol version 1"});
    const auto *operation = request->if_contains("op");
    if (!operation || !operation->is_string())
      return reply(id, {}, Failure{"invalid-request", "Expected an operation name"});
    auto op = string(operation);
#ifdef SINGZ_SITE_TEST_HOOKS
    if (op == "test-close-check" && fixture_ && greeted_ && request->size() == 3 &&
        pending_ && pending_->mode == SiteMode::Check && !requestDeadline_) {
      PostMessageW(window_, WM_CLOSE, 0, 0);
      return reply(id);
    }
#endif
    constexpr std::string_view commands[]{"hello", "account", "connect", "logout", "search", "metadata", "abort", "shutdown"};
    if (std::find(std::begin(commands), std::end(commands), op) == std::end(commands))
      return reply(id, {}, Failure{"unknown-operation", "Unknown site operation"});
    for (const auto &field : *request) {
      auto name = field.key();
      if (name == "v" || name == "id" || name == "op" ||
          (op == "search" && (name == "query" || name == "offset")) ||
          (op == "metadata" && name == "release") || (op == "connect" && (name == "purpose" || name == "title")))
        continue;
      return reply(id, {}, Failure{"invalid-request", "Unexpected request field"});
    }
    if (op == "hello") {
      if (greeted_)
        return reply(id, {}, Failure{"invalid-request", "Hello has already completed"});
      greeted_ = true;
      json::array supported;
      for (auto command : commands)
        supported.emplace_back(command);
      return reply(id, {{"protocol", 1}, {"sourceStamp", SINGZ_SITE_SOURCE_STAMP}, {"commands", std::move(supported)}});
    }
    if (!greeted_)
      return reply(id, {}, Failure{"hello-required", "Send hello before using the site helper"});
    if (op == "shutdown") {
      fail(cancelled);
      complete();
      reply(id);
      return stop();
    }
    if (op == "abort") {
      const bool aborted = pending_ && !completion_ &&
                           (pending_->op == "search" || pending_->op == "metadata");
      if (aborted)
        fail(cancelled);
      return reply(id, {{"aborted", aborted}});
    }
    if (pending_)
      return reply(id, {}, Failure{"busy", "Another site request is in progress"});

    Pending task{id, std::string(op), {}, {}, SiteMode::Request, {}};
    if (op == "search") {
      const auto rawQuery = string(request->if_contains("query"));
      uint64_t offset = 0;
      if (rawQuery.empty() || !unsignedNumber(request->if_contains("offset"), offset) || offset > 10000)
        return reply(id, {}, Failure{"invalid-request", "Use a valid Latin or Cyrillic search and result offset"});
      auto query = encodedQuery(rawQuery);
      if (query.empty())
        return reply(id, {}, Failure{"invalid-search-chars", "Use a valid Latin or Cyrillic search"});
      task.url = origin_ + "/forum/tracker.php?nm=" + query + "&o=10&s=2&start=" + std::to_string(offset);
    } else if (op == "metadata") {
      auto release = string(request->if_contains("release"));
      if (!releaseAllowed(release))
        return reply(id, {}, Failure{"invalid-request", "Invalid release identifier"});
      task.release = release;
    } else if (op == "connect") {
      const auto purpose = request->if_contains("purpose");
      const auto title = request->if_contains("title");
      const auto text = string(title);
      auto wide = toWide(text);
      if ((purpose && string(purpose) != "signIn" && string(purpose) != "check") ||
          (title && (!title->is_string() || wide.size() > 80 ||
                     std::any_of(wide.begin(), wide.end(), [](wchar_t ch) {
                       return ch < 0x20 || (ch >= 0x7f && ch <= 0x9f);
                     }))))
        return reply(id, {}, Failure{"invalid-request", "Invalid connection purpose or title"});
      task.mode = string(purpose) == "check" ? SiteMode::Check : SiteMode::SignIn;
      task.title = wide.empty() ? (task.mode == SiteMode::Check ? L"RuTracker check" : L"Sign in to RuTracker")
                                : std::move(wide);
    }
    pending_ = std::move(task);
    const auto generation = ++generation_;
    // Bound browser setup separately from the page driver's deadlines.
    requestDeadline_ = GetTickCount64() + browserStartupMs;
    if (!SetTimer(window_, requestTimer, browserStartupMs, nullptr))
      return fail(unavailable);
    startBrowser(generation);
  }

  void startBrowser(uint64_t generation) {
    if (environment_)
      return startView(generation);
    CoString version;
    const auto availability = missingRuntime_ ? HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) :
        GetAvailableCoreWebView2BrowserVersionString(nullptr, &version.value);
    if (availability == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) ||
        availability == HRESULT_FROM_WIN32(ERROR_PATH_NOT_FOUND) ||
        (SUCCEEDED(availability) && !version.value))
      return fail(noRuntime);
    if (FAILED(availability))
      return fail(unavailable);
    auto options = Make<CoreWebView2EnvironmentOptions>();
    if (!options || FAILED(options->put_AllowSingleSignOnUsingOSPrimaryAccount(FALSE)))
      return fail(unavailable);
    if (fixture_ && FAILED(options->put_AdditionalBrowserArguments(
            L"--disable-background-networking --disable-component-update --no-proxy-server "
            L"--host-resolver-rules=\"MAP * ~NOTFOUND, EXCLUDE 127.0.0.1\"")))
      return fail(unavailable);
    auto completed = Callback<ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler>(
        [this, generation](HRESULT status, ICoreWebView2Environment *environment) -> HRESULT {
      if (!current(generation))
        return S_OK;
      if (FAILED(status) || !environment) {
        fail(status == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) ? noRuntime : unavailable);
        return S_OK;
      }
      ComPtr<ICoreWebView2Environment7> modern;
      CoString actual;
      if (FAILED(environment->QueryInterface(IID_PPV_ARGS(&modern))) ||
          FAILED(modern->get_UserDataFolder(&actual.value)) || !actual.value ||
          CompareStringOrdinal(actual.value, -1, folder_.c_str(), -1, TRUE) != CSTR_EQUAL) {
        fail(unavailable);
        return S_OK;
      }
      environment_ = environment;
      ComPtr<ICoreWebView2Environment5> lifetime;
      auto exited = Callback<ICoreWebView2BrowserProcessExitedEventHandler>(
          [this](auto *, auto *args) -> HRESULT {
        UINT32 process = 0;
        if (SUCCEEDED(args->get_BrowserProcessId(&process)) && process == browser_) {
          browser_ = 0;
          if (stopped_)
            PostQuitMessage(0);
        }
        return S_OK;
      });
      EventRegistrationToken token{};
      if (FAILED(environment_.As(&lifetime)) || FAILED(lifetime->add_BrowserProcessExited(exited.Get(), &token))) {
        environment_.Reset();
        fail(unavailable);
        return S_OK;
      }
      startView(generation);
      return S_OK;
    });
    const auto status = CreateCoreWebView2EnvironmentWithOptions(nullptr, folder_.c_str(), options.Get(), completed.Get());
    if (FAILED(status))
      fail(status == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND) ? noRuntime : unavailable);
  }

  void startView(uint64_t generation) {
    if (view_ && browser_)
      return beginOperation(generation);
    closeView();
    auto completed = Callback<ICoreWebView2CreateCoreWebView2ControllerCompletedHandler>(
        [this, generation](HRESULT status, ICoreWebView2Controller *controller) -> HRESULT {
      if (!current(generation)) {
        if (controller)
          controller->Close();
        return S_OK;
      }
      if (FAILED(status) || !controller) {
        fail(unavailable);
        return S_OK;
      }
      controller_ = controller;
      if (FAILED(controller_->get_CoreWebView2(&view_)) ||
          FAILED(view_->get_BrowserProcessId(&browser_)) || !configureView()) {
        fail(unavailable);
        return S_OK;
      }
      resize();
      prepareBrowser(generation);
      return S_OK;
    });
    if (FAILED(environment_->CreateCoreWebView2Controller(window_, completed.Get())))
      fail(unavailable);
  }

  bool configureView() {
    ComPtr<ICoreWebView2Settings> settings;
    ComPtr<ICoreWebView2Settings3> shortcuts;
    ComPtr<ICoreWebView2Settings4> privacy;
    ComPtr<ICoreWebView2Controller4> drop;
    ComPtr<ICoreWebView2_2> resources;
    ComPtr<ICoreWebView2_4> downloads;
    ComPtr<ICoreWebView2_5> certificate;
    ComPtr<ICoreWebView2_10> basicAuth;
    ComPtr<ICoreWebView2_18> externalUri;
    ComPtr<ICoreWebView2_22> allResources;
    if (FAILED(view_->get_Settings(&settings)) || FAILED(settings.As(&shortcuts)) ||
        FAILED(settings.As(&privacy)) || FAILED(controller_.As(&drop)) || FAILED(view_.As(&resources)) ||
        FAILED(view_.As(&downloads)) || FAILED(view_.As(&externalUri)) || FAILED(view_.As(&allResources)) ||
        FAILED(view_.As(&certificate)) || FAILED(view_.As(&basicAuth)) ||
        FAILED(settings->put_IsWebMessageEnabled(FALSE)) || FAILED(settings->put_AreHostObjectsAllowed(FALSE)) ||
        FAILED(settings->put_AreDevToolsEnabled(FALSE)) || FAILED(settings->put_AreDefaultContextMenusEnabled(FALSE)) ||
        FAILED(settings->put_AreDefaultScriptDialogsEnabled(FALSE)) || FAILED(drop->put_AllowExternalDrop(FALSE)) ||
        FAILED(shortcuts->put_AreBrowserAcceleratorKeysEnabled(FALSE)) ||
        FAILED(privacy->put_IsPasswordAutosaveEnabled(FALSE)) || FAILED(privacy->put_IsGeneralAutofillEnabled(FALSE)))
      return false;

    EventRegistrationToken token{};
    auto denyPopup = Callback<ICoreWebView2NewWindowRequestedEventHandler>(
        [](auto *, auto *args) -> HRESULT { return args->put_Handled(TRUE); });
    auto denyPermission = Callback<ICoreWebView2PermissionRequestedEventHandler>(
        [](auto *, auto *args) -> HRESULT { return args->put_State(COREWEBVIEW2_PERMISSION_STATE_DENY); });
    auto denyExternal = Callback<ICoreWebView2LaunchingExternalUriSchemeEventHandler>(
        [](auto *, auto *args) -> HRESULT { return args->put_Cancel(TRUE); });
    auto denyCertificate = Callback<ICoreWebView2ClientCertificateRequestedEventHandler>(
        [](auto *, auto *args) -> HRESULT {
      args->put_Cancel(TRUE);
      return args->put_Handled(TRUE);
    });
    auto denyBasicAuth = Callback<ICoreWebView2BasicAuthenticationRequestedEventHandler>(
        [](auto *, auto *args) -> HRESULT { return args->put_Cancel(TRUE); });
    auto denyDownload = Callback<ICoreWebView2DownloadStartingEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      args->put_Handled(TRUE);
      const auto status = args->put_Cancel(TRUE);
      // This event can arrive after its request has already failed as an
      // interrupted navigation. It must not fail the request that came next.
      ComPtr<ICoreWebView2DownloadOperation> download;
      CoString uri;
      const bool own = !navigationUrl_.empty() && SUCCEEDED(args->get_DownloadOperation(&download)) &&
                       SUCCEEDED(download->get_Uri(&uri.value)) && uri.utf8() == navigationUrl_;
      // A frame of the displayed sign-in page has its own address, and nothing
      // else would end the sign-in.
      const bool signIn = pending_ && pending_->op == "connect" && documentCommitted_;
      if (sender == view_.Get() && pending_ && (own || signIn))
        fail(blocked);
      return status;
    });
    auto navigation = Callback<ICoreWebView2NavigationStartingEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      if (sender != view_.Get() || !pending_ || completion_)
        return args->put_Cancel(TRUE);
      CoString uri;
      if (FAILED(args->get_Uri(&uri.value))) {
        args->put_Cancel(TRUE);
        fail(blocked);
        return S_OK;
      }
      const auto address = uri.utf8();
      const bool logout = pending_->op == "logout";
      if (logout ? address != "about:blank" : !sameOrigin(address)) {
        args->put_Cancel(TRUE);
        fail(logout ? blocked : blockedOrigin);
        return S_OK;
      }
      UINT64 id = 0;
      if (FAILED(args->get_NavigationId(&id))) {
        args->put_Cancel(TRUE);
        fail(loadFailed);
        return S_OK;
      }
      if (!expectedURL_.empty()) {
        if (address != expectedURL_)
          return args->put_Cancel(TRUE);
        expectedURL_.clear();
      } else if (pending_->mode == SiteMode::Request && !wait_.loadingGate() && !logout) {
        return args->put_Cancel(TRUE);
      }
      if (navigation_ != id) {
        navigation_ = id;
        documentCommitted_ = false;
        context_ = 0;
        bodyContext_ = 0;
        wait_.started();
      }
      navigationUrl_ = address;
      return S_OK;
    });
    auto frame = Callback<ICoreWebView2NavigationStartingEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      CoString uri;
      if (sender != view_.Get() || !pending_ || completion_ || FAILED(args->get_Uri(&uri.value)))
        return args->put_Cancel(TRUE);
      auto address = uri.utf8();
      if (!allowsFrame(address))
        return args->put_Cancel(TRUE);
      return S_OK;
    });
    auto resource = Callback<ICoreWebView2WebResourceRequestedEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      ComPtr<ICoreWebView2WebResourceRequest> request;
      CoString uri;
      if (sender == view_.Get() && pending_ && !completion_ && pending_->op != "logout" &&
          SUCCEEDED(args->get_Request(&request)) &&
          SUCCEEDED(request->get_Uri(&uri.value)) && allowsResource(uri.utf8(), args, request.Get()))
        return S_OK;
      ComPtr<ICoreWebView2WebResourceResponse> blockedResponse;
      auto status = environment_->CreateWebResourceResponse(nullptr, 403, L"Blocked", L"", &blockedResponse);
      if (SUCCEEDED(status))
        status = args->put_Response(blockedResponse.Get());
      if (FAILED(status) && sender == view_.Get() && pending_)
        fail(blocked);
      return status;
    });
    auto completed = Callback<ICoreWebView2NavigationCompletedEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      if (sender == view_.Get() && pending_ && !completion_)
        pageLoaded(generation_, args);
      return S_OK;
    });
    auto response = Callback<ICoreWebView2WebResourceResponseReceivedEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      if (sender != view_.Get() || !pending_ || completion_ || navigationUrl_.empty())
        return S_OK;
      ComPtr<ICoreWebView2WebResourceRequest> request;
      ComPtr<ICoreWebView2WebResourceResponseView> resource;
      ComPtr<ICoreWebView2HttpResponseHeaders> headers;
      CoString uri, disposition;
      if (SUCCEEDED(args->get_Request(&request)) && SUCCEEDED(request->get_Uri(&uri.value)) &&
          uri.utf8() == navigationUrl_ && SUCCEEDED(args->get_Response(&resource)) &&
          SUCCEEDED(resource->get_Headers(&headers)) &&
          SUCCEEDED(headers->GetHeader(L"Content-Disposition", &disposition.value)) &&
          equalAscii(disposition.utf8().substr(0, 10), "attachment"))
        fail(blocked);
      return S_OK;
    });
    auto content = Callback<ICoreWebView2ContentLoadingEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      UINT64 navigation = 0;
      if (sender == view_.Get() && pending_ && !completion_ &&
          SUCCEEDED(args->get_NavigationId(&navigation)) && navigation != 0 && navigation == navigation_) {
        // A 403 can be the site's actual challenge document. Evaluation
        // separately requires the site's origin in the browser and the world.
        BOOL errorPage = TRUE;
        const bool pageAvailable = SUCCEEDED(args->get_IsErrorPage(&errorPage)) && !errorPage;
        documentCommitted_ = true;
        wait_.committed(now(), pageAvailable);
        drive();
      }
      return S_OK;
    });
    auto terminated = Callback<ICoreWebView2ProcessFailedEventHandler>(
        [this](auto *sender, auto *args) -> HRESULT {
      COREWEBVIEW2_PROCESS_FAILED_KIND kind{};
      if (sender == view_.Get() && pending_ && SUCCEEDED(args->get_ProcessFailedKind(&kind)) &&
          (kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED ||
           kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED))
        fail(unavailable);
      return S_OK;
    });
    return SUCCEEDED(view_->add_NewWindowRequested(denyPopup.Get(), &token)) &&
           SUCCEEDED(view_->add_PermissionRequested(denyPermission.Get(), &token)) &&
           SUCCEEDED(certificate->add_ClientCertificateRequested(denyCertificate.Get(), &token)) &&
           SUCCEEDED(basicAuth->add_BasicAuthenticationRequested(denyBasicAuth.Get(), &token)) &&
           SUCCEEDED(externalUri->add_LaunchingExternalUriScheme(denyExternal.Get(), &token)) &&
           SUCCEEDED(downloads->add_DownloadStarting(denyDownload.Get(), &token)) &&
           SUCCEEDED(view_->add_NavigationStarting(navigation.Get(), &token)) &&
           SUCCEEDED(view_->add_FrameNavigationStarting(frame.Get(), &token)) &&
           SUCCEEDED(view_->add_ContentLoading(content.Get(), &token)) &&
           SUCCEEDED(view_->add_NavigationCompleted(completed.Get(), &token)) &&
           SUCCEEDED(resources->add_WebResourceResponseReceived(response.Get(), &token)) &&
           SUCCEEDED(view_->add_ProcessFailed(terminated.Get(), &token)) &&
           SUCCEEDED(view_->add_WebResourceRequested(resource.Get(), &token)) &&
           SUCCEEDED(allResources->AddWebResourceRequestedFilterWithRequestSourceKinds(
               L"*", COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL, COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL));
  }

  bool sameOrigin(std::string_view uri) const {
    return exactOrigin(parseOrigin(uri), parseOrigin(origin_));
  }

  void stopLoad() {
    if (!view_)
      return;
    view_->Stop();
    if (bodyContext_) {
      const auto cancel = toWide(json::serialize(json::object{
          {"contextId", bodyContext_}, {"expression", "globalThis.singzSiteAbort?.abort()"},
      }));
      view_->CallDevToolsProtocolMethod(L"Runtime.evaluate", cancel.c_str(), nullptr);
    }
  }

  bool allowsFrame(std::string_view uri) const {
    return navigationAllowed(parseOrigin(uri), uri, parseOrigin(origin_), parseOrigin(challenge_), true, false);
  }

  bool allowsResource(std::string_view uri, ICoreWebView2WebResourceRequestedEventArgs *args,
                      ICoreWebView2WebResourceRequest *request) {
    if (sameOrigin(uri))
      return true;
    COREWEBVIEW2_WEB_RESOURCE_CONTEXT context{};
    if (!exactOrigin(parseOrigin(uri), parseOrigin(challenge_)) ||
        FAILED(args->get_ResourceContext(&context)))
      return false;
    if (context != COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT)
      return true;
    // Do not admit a form submission to the challenge origin.
    CoString method;
    return SUCCEEDED(request->get_Method(&method.value)) && method.utf8() == "GET";
  }

  void prepareBrowser(uint64_t generation) {
    // CDP is internal to the helper. No remote debugging port or page bridge.
    // File chooser interception prevents a page asking the user for local files.
    devTools(generation, 0, L"Page.setInterceptFileChooserDialog", {{"enabled", true}}, unavailable,
             [this, generation](const json::object &) {
      // Block outside requests in Chromium as well. A WebView2 navigation
      // cancellation can arrive after a speculative GET has been sent.
      json::array allowed{
          json::object{{"urlPattern", origin_ + "/*"}, {"block", false}},
          json::object{{"urlPattern", challenge_ + "/*"}, {"block", false}},
      };
      devTools(generation, 0, L"Network.setBlockedURLs",
               {{"urlPatterns", std::move(allowed)}, {"urls", json::array{"*://*/*"}}},
               unavailable, [this, generation](const json::object &) { protectChallenge(generation); });
    });
  }

  static const json::object *mainFrame(const json::object &tree) {
    const auto *frameTree = tree.if_contains("frameTree");
    const auto *frame = frameTree && frameTree->is_object() ? frameTree->as_object().if_contains("frame") : nullptr;
    return frame ? frame->if_object() : nullptr;
  }

  void protectChallenge(uint64_t generation) {
    // Only challenge-origin document requests are observed here. The forum
    // login submission is handled entirely by the browser.
    if (origin_ == challenge_)
      return beginOperation(generation);
    devTools(generation, 0, L"Page.getFrameTree", {}, unavailable, [this, generation](const json::object &tree) {
      const auto *frame = mainFrame(tree);
      if (!frame)
        return fail(unavailable);
      topFrame_ = string(frame->if_contains("id"));
      if (topFrame_.empty() ||
          FAILED(view_->GetDevToolsProtocolEventReceiver(L"Fetch.requestPaused", &fetchEvents_)))
        return fail(unavailable);
      auto check = Callback<ICoreWebView2DevToolsProtocolEventReceivedEventHandler>(
          [this](auto *sender, auto *args) -> HRESULT {
        if (sender != view_.Get())
          return S_OK;
        CoString parameters;
        if (FAILED(args->get_ParameterObjectAsJson(&parameters.value))) {
          fail(blocked);
          return S_OK;
        }
        const auto paused = parse(parameters.utf8());
        const auto *event = paused.if_object();
        if (!event) {
          fail(blocked);
          return S_OK;
        }
        const auto requestId = string(event->if_contains("requestId"));
        const auto frameId = string(event->if_contains("frameId"));
        auto *requestValue = event->if_contains("request");
        const auto *request = requestValue ? requestValue->if_object() : nullptr;
        const bool allow = pending_ && !completion_ && !frameId.empty() && frameId != topFrame_ &&
                           request && string(request->if_contains("method")) == "GET";
        json::object decision{{"requestId", requestId}};
        if (!allow)
          decision["errorReason"] = "BlockedByClient";
        auto encoded = toWide(json::serialize(decision));
        if (FAILED(view_->CallDevToolsProtocolMethod(
                allow ? L"Fetch.continueRequest" : L"Fetch.failRequest", encoded.c_str(), nullptr)))
          fail(blocked);
        return S_OK;
      });
      EventRegistrationToken token{};
      if (FAILED(fetchEvents_->add_DevToolsProtocolEventReceived(check.Get(), &token)))
        return fail(unavailable);
      json::array patterns{json::object{{"urlPattern", challenge_ + "/*"}, {"resourceType", "Document"}}};
      devTools(generation, 0, L"Fetch.enable", {{"patterns", std::move(patterns)}},
               unavailable, [this, generation](const json::object &) { beginOperation(generation); });
    });
  }

  void beginOperation(uint64_t generation) {
    if (pending_->op == "account")
      return account(generation);
    if (pending_->op == "logout")
      return navigate("about:blank");
    requestDeadline_ = 0;
    KillTimer(window_, requestTimer);
    if (!SetTimer(window_, siteTimer, 100, nullptr))
      return fail(unavailable);
    if (pending_->mode != SiteMode::Request && visibleWindow_) {
      SetWindowTextW(window_, pending_->title.c_str());
      ShowWindow(window_, SW_SHOW);
      SetForegroundWindow(window_);
      controller_->put_IsVisible(TRUE);
      controller_->MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
    }
    wait_.begin(pending_->mode, now());
    drive();
  }

  void navigate(std::string url) {
    expectedURL_ = std::move(url);
    if (FAILED(view_->Navigate(toWide(expectedURL_).c_str()))) {
      if (pending_->op == "logout")
        return fail(logoutFailed);
      wait_.failed();
      drive();
    }
  }

  void pageLoaded(uint64_t generation, ICoreWebView2NavigationCompletedEventArgs *args) {
    UINT64 navigation = 0;
    BOOL success = FALSE;
    if (FAILED(args->get_NavigationId(&navigation)) || navigation == 0 || navigation != navigation_)
      return;
    if (pending_->op == "logout") {
      CoString source;
      if (FAILED(args->get_IsSuccess(&success)) || !success ||
          FAILED(view_->get_Source(&source.value)) || source.utf8() != "about:blank")
        return fail(logoutFailed);
      return logout(generation);
    }

    if (SUCCEEDED(args->get_IsSuccess(&success)) && success)
      return;
    ComPtr<ICoreWebView2NavigationCompletedEventArgs2> response;
    int status = 0;
    if (SUCCEEDED(args->QueryInterface(IID_PPV_ARGS(&response))))
      response->get_HttpStatusCode(&status);
    if (pending_->mode != SiteMode::Request) {
      // Keep reading a committed HTTP error page, which may be the challenge.
      // The driver otherwise distinguishes first-page failure from a failed
      // navigation after the sheet has already shown a page.
      if (documentCommitted_ && status >= 400)
        return;
      wait_.failed();
      return drive();
    }
    COREWEBVIEW2_WEB_ERROR_STATUS error{};
    if (SUCCEEDED(args->get_WebErrorStatus(&error)) &&
        error == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED) {
      if (documentCommitted_)
        return;
      return fail(blocked);
    }
    if (documentCommitted_ && status)
      return;
    if (status >= 200 && status < 300)
      return fail(blocked);
    if (documentCommitted_)
      return fail(unreachable);
    wait_.failed();
    drive();
  }

  using DevToolsResult = std::function<void(const json::object &)>;

  void devTools(uint64_t generation, uint64_t navigation, LPCWSTR method, json::object arguments,
                std::optional<Failure> error, DevToolsResult completed) {
    auto deliver = [this, generation, navigation, error, completed = std::move(completed)](
                       HRESULT status, LPCWSTR value) {
      if (!current(generation) || (navigation && navigation != navigation_))
        return;
      if (SUCCEEDED(status) && value && wcsnlen(value, metadataFrameLimit + 1) <= metadataFrameLimit) {
        const auto decoded = parse(toUtf8(value));
        if (const auto *result = decoded.if_object(); result && !result->contains("exceptionDetails"))
          return completed(*result);
      }
      if (error)
        fail(*error);
      else
        completed({});
    };
    auto handler = Callback<ICoreWebView2CallDevToolsProtocolMethodCompletedHandler>(
        [deliver](HRESULT result, LPCWSTR value) -> HRESULT {
      deliver(result, value);
      return S_OK;
    });
    auto parameters = toWide(json::serialize(arguments));
    const auto status = view_->CallDevToolsProtocolMethod(method, parameters.c_str(), handler.Get());
    if (FAILED(status))
      deliver(status, nullptr);
  }

  void drive() {
    if (!pending_ || completion_)
      return;
    const auto step = wait_.poll(now());
    switch (step.kind) {
      case SiteStep::None: return;
      case SiteStep::Finish: return siteResult(step);
      case SiteStep::NavigateGate:
      case SiteStep::NavigateLogin: return navigate(origin_ + step.text);
      default: return evaluate(step);
    }
  }

  void evaluated(const Step &step, Evaluation result = {}) {
    wait_.evaluated(step.token, std::move(result), now());
    drive();
  }

  void evaluate(const Step &step) {
    CoString source;
    if (!documentCommitted_ || FAILED(view_->get_Source(&source.value)) || !sameOrigin(source.utf8()))
      return evaluated(step);
    const auto generation = generation_, navigation = navigation_;
    if (context_)
      return runScript(generation, navigation, step);
    devTools(generation, navigation, L"Page.getFrameTree", {}, {}, [this, generation, navigation, step](const json::object &tree) {
      if (!wait_.accepts(step.token))
        return;
      const auto *frame = mainFrame(tree);
      if (!frame || !sameOrigin(string(frame->if_contains("url"))))
        return evaluated(step);
      const auto id = string(frame->if_contains("id"));
      if (id.empty())
        return evaluated(step);
      topFrame_ = id;
      devTools(generation, navigation, L"Page.createIsolatedWorld", {{"frameId", id}, {"worldName", "singz-site"}},
               {}, [this, generation, navigation, step](const json::object &world) {
        if (!wait_.accepts(step.token))
          return;
        if (!unsignedNumber(world.if_contains("executionContextId"), context_))
          return evaluated(step);
        runScript(generation, navigation, step);
      });
    });
  }

  void runScript(uint64_t generation, uint64_t navigation, const Step &step) {
    if (!wait_.accepts(step.token))
      return;
    const bool metadata = pending_->op == "metadata";
    const bool body = step.kind == SiteStep::Body;
    std::string script = evaluationScript(step.kind, metadata);
    if (!body && step.kind != SiteStep::Stamp)
      script = "return (" + script + ");";
    std::string expression = "(async()=>{const origin=" + json::serialize(json::value(origin_)) +
                             ";if(location.origin!==origin)throw new Error();";
    if (body) {
      const auto &argument = metadata ? pending_->release : pending_->url;
      expression += metadata ? "const topics=" : "const urls=";
      expression += json::serialize(json::array{argument}) + ";";
      bodyContext_ = context_;
    }
    expression += script + "})()";
    devTools(generation, navigation, L"Runtime.evaluate",
             {{"contextId", context_}, {"expression", expression}, {"awaitPromise", true}, {"returnByValue", true}},
             {}, [this, step, body, metadata](const json::object &decoded) {
      if (!wait_.accepts(step.token))
        return;
      const auto *result = object(decoded.if_contains("result"));
      const auto value = string(result ? result->if_contains("value") : nullptr);
      if (value.size() > (body && metadata ? metadataFrameLimit : replyLimit))
        return fail({"frame-too-large", "The site helper reply exceeds its size limit"});
      Evaluation answer;
      if (step.kind == SiteStep::ReadCheck || step.kind == SiteStep::Sheet || step.kind == SiteStep::Gate) {
        const auto parsed = parse(value);
        if (const auto *page = parsed.if_object()) {
          const auto state = string(page->if_contains("state"));
          const auto *marks = object(page->if_contains("marks"));
          answer.page = {state == "signed-in", state == "challenge",
                         marks && isTrue(marks->if_contains("stale")),
                         marks && isTrue(marks->if_contains("loading")), isTrue(page->if_contains("passed"))};
          const auto *data = object(page->if_contains("data"));
          const auto gateState = string(data ? data->if_contains("state") : nullptr);
          answer.gateUsable = isTrue(page->if_contains("ok")) &&
                              (gateState == "signed-in" || gateState == "unknown");
        }
      }
      answer.text = value;
      evaluated(step, std::move(answer));
    });
  }

  void siteResult(const Step &step) {
    switch (step.answer) {
      case SiteAnswer::Challenge: return fail(challengeNeeded);
      case SiteAnswer::Unreachable: return fail(unreachable);
      case SiteAnswer::CheckNotFinished: return fail(checkNotFinished);
      case SiteAnswer::Connected:
      case SiteAnswer::SignedOut: return finish({{"connected", step.answer == SiteAnswer::Connected}});
      case SiteAnswer::Script: break;
    }
    const bool metadata = pending_->op == "metadata";
    const auto parsed = parse(step.text);
    const auto *result = parsed.if_object();
    if (!result)
      return fail(scriptFailure({}, metadata));
    const auto *data = object(result->if_contains("data"));
    const auto *results = data ? data->if_contains("results") : nullptr;
    const auto *items = results ? results->if_array() : nullptr;
    const auto *item = items && items->size() == 1 ? items->front().if_object() : nullptr;
    if (isTrue(result->if_contains("ok")) && item) {
      if (metadata && item->contains("b64"))
        return metadataResult(item->if_contains("b64"));
      const auto *search = object(item->if_contains("data"));
      if (!metadata && isTrue(item->if_contains("ok")) && search)
        return finish(*search);
    }
    const auto *error = result->if_contains("error");
    if (!error && item)
      error = item->if_contains("error");
    fail(scriptFailure(string(error), metadata));
  }

  void metadataResult(const json::value *value) {
    auto encoded = string(value);
    DWORD length = 0;
    if (encoded.empty() || encoded.size() > (metadataLimit + 2) / 3 * 4 ||
        !CryptStringToBinaryA(encoded.data(), static_cast<DWORD>(encoded.size()),
                              CRYPT_STRING_BASE64 | CRYPT_STRING_STRICT, nullptr, &length, nullptr, nullptr) ||
        length == 0 || length > metadataLimit)
      return fail(metadataFailed);
    // The shared isolated script checks the first byte before encoding.
    // Its base64 can only begin with Z and then A through P for a leading 'd'.
    if (encoded.size() < 2 || encoded[0] != 'Z' || encoded[1] < 'A' || encoded[1] > 'P')
      return fail(metadataFailed);
    finish({{"metadata", encoded}});
  }

  void account(uint64_t generation) {
    ComPtr<ICoreWebView2_2> browser;
    ComPtr<ICoreWebView2CookieManager> manager;
    if (FAILED(view_.As(&browser)) || FAILED(browser->get_CookieManager(&manager)))
      return fail(unavailable);
    auto handler = Callback<ICoreWebView2GetCookiesCompletedHandler>(
        [this, generation](HRESULT status, ICoreWebView2CookieList *cookies) -> HRESULT {
      if (!current(generation))
        return S_OK;
      UINT count = 0;
      if (FAILED(status) || !cookies || FAILED(cookies->get_Count(&count))) {
        fail(unavailable);
        return S_OK;
      }
      const auto origin = parseOrigin(origin_);
      for (UINT i = 0; i < count; ++i) {
        ComPtr<ICoreWebView2Cookie> cookie;
        CoString name, domain, path, value;
        BOOL session = FALSE;
        double expires = 0;
        if (SUCCEEDED(cookies->GetValueAtIndex(i, &cookie)) &&
            SUCCEEDED(cookie->get_Name(&name.value)) && SUCCEEDED(cookie->get_Domain(&domain.value)) &&
            SUCCEEDED(cookie->get_Path(&path.value)) && SUCCEEDED(cookie->get_IsSession(&session)) &&
            SUCCEEDED(cookie->get_Expires(&expires)) &&
            sessionCookie(domain.utf8(), origin.host, path.utf8(), name.utf8(), true,
                          session || expires > std::time(nullptr)) &&
            SUCCEEDED(cookie->get_Value(&value.value)) && value.value && *value.value) {
          finish({{"connected", true}});
          return S_OK;
        }
      }
      finish({{"connected", false}});
      return S_OK;
    });
    if (FAILED(manager->GetCookies(toWide(origin_ + "/forum/index.php").c_str(), handler.Get())))
      fail(unavailable);
  }

  void logout(uint64_t generation) {
    ComPtr<ICoreWebView2_13> browser;
    ComPtr<ICoreWebView2Profile> profile;
    ComPtr<ICoreWebView2Profile2> clear;
    if (FAILED(view_.As(&browser)) || FAILED(browser->get_Profile(&profile)) || FAILED(profile.As(&clear)))
      return fail(logoutFailed);
    auto handler = Callback<ICoreWebView2ClearBrowsingDataCompletedHandler>([this, generation](HRESULT status) -> HRESULT {
      if (current(generation)) {
        if (FAILED(status))
          fail(logoutFailed);
        else
          finish({{"connected", false}});
      }
      return S_OK;
    });
    if (FAILED(clear->ClearBrowsingDataAll(handler.Get())))
      fail(logoutFailed);
  }

  const fs::path folder_;
  const std::string origin_;
  const std::string challenge_;
  const bool fixture_;
  const bool visibleWindow_;
  const bool missingRuntime_;
  HWND window_ = nullptr;
  bool greeted_ = false;
  bool stopped_ = false;
  bool documentCommitted_ = false;
  uint64_t generation_ = 0;
  UINT64 navigation_ = 0;
  uint64_t context_ = 0;
  uint64_t bodyContext_ = 0;
  std::string navigationUrl_;
  std::string expectedURL_;
  std::string topFrame_;
  UINT32 browser_ = 0;
  ULONGLONG requestDeadline_ = 0;
  // Idle resource blocking can leave the hidden challenge unable to resume.
  SiteWait wait_{gatePath, CheckStartup::LoadGate};
  std::optional<Pending> pending_;
  std::optional<Completion> completion_;
  std::shared_ptr<Inbox> inbox_ = std::make_shared<Inbox>();
  ComPtr<ICoreWebView2Environment> environment_;
  ComPtr<ICoreWebView2Controller> controller_;
  ComPtr<ICoreWebView2> view_;
  ComPtr<ICoreWebView2DevToolsProtocolEventReceiver> fetchEvents_;
};
} // namespace

int wmain(int argc, wchar_t **argv) {
  if (argc < 3 || std::wstring_view(argv[1]) != L"--root")
    return 2;
  std::string origin(productionOrigin), challenge(productionChallenge);
  bool fixture = false, visibleWindow = true, missingRuntime = false;
#ifdef SINGZ_SITE_TEST_HOOKS
  visibleWindow = argc > 5 && std::wstring_view(argv[argc - 1]) == L"--test-show-window";
  if (visibleWindow)
    --argc;
  if (argc > 5 && std::wstring_view(argv[argc - 1]) == L"--test-no-runtime") {
    missingRuntime = true;
    --argc;
  }
  if ((argc != 5 && argc != 7) || std::wstring_view(argv[3]) != L"--test-origin")
    return 2;
  origin = toUtf8(argv[4]);
  challenge = origin;
  if (argc == 7) {
    if (std::wstring_view(argv[5]) != L"--test-challenge-origin")
      return 2;
    challenge = toUtf8(argv[6]);
  }
  if (!loopbackOrigin(origin) || !loopbackOrigin(challenge))
    return 2;
  fixture = true;
#else
  if (argc != 3)
    return 2;
#endif
  const fs::path root(argv[2]);
  if (!prepareRoot(root))
    return 2;
  ProfileLock lock;
  if (!lock.acquire(root / L"site.lock"))
    return 1;
  const auto folder = root / L"site-webview2";
  if (!prepareRoot(folder))
    return 1;

  // The loader otherwise admits environment overrides of the executable,
  // user-data folder and browser flags (including remote debugging).
  for (auto name : {L"WEBVIEW2_BROWSER_EXECUTABLE_FOLDER", L"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                    L"WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER", L"WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER"}) {
    if (!SetEnvironmentVariableW(name, nullptr) && GetLastError() != ERROR_ENVVAR_NOT_FOUND)
      return 1;
  }
  if (!SetEnvironmentVariableW(L"WEBVIEW2_USER_DATA_FOLDER", folder.c_str()) ||
      _setmode(_fileno(stdin), _O_BINARY) < 0 || _setmode(_fileno(stdout), _O_BINARY) < 0 ||
      FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED)))
    return 1;

  int result;
  {
    Site site(folder, std::move(origin), std::move(challenge), fixture, visibleWindow, missingRuntime);
    result = site.run();
  }
  CoUninitialize();
  return result;
}
