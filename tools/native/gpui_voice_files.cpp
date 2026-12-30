#include "gpui_voice_files.h"

#include "take_conform.h"
#include "take_writer.h"
#include <nlohmann/json.hpp>

#include <fstream>
#include <iostream>
#include <stdexcept>

namespace singz::tools {
namespace {
using Json = nlohmann::json;
constexpr size_t requestLimit = 4 * 1024 * 1024;
constexpr size_t pointLimit = 20000;

const Json& boundedArray(const Json& request, const char* field, size_t limit) {
  const auto& array = request.at(field);
  if (!array.is_array() || array.size() > limit) throw std::invalid_argument("Invalid conform array");
  return array;
}

uint64_t unsignedField(const Json& value, const char* field) {
  const auto& number = value.at(field);
  if (!number.is_number_unsigned()) throw std::invalid_argument("Invalid conform frame count");
  return number.get<uint64_t>();
}

TakeConformRequest readRequest(const char* path) {
  std::ifstream file(takeConformFilePath(path), std::ios::binary);
  std::string bytes(requestLimit + 1, '\0');
  file.read(bytes.data(), static_cast<std::streamsize>(bytes.size()));
  const auto count = file.gcount();
  if (file.bad() || !file.eof() || count > static_cast<std::streamsize>(requestLimit))
    throw std::invalid_argument("Invalid conform request size");
  bytes.resize(static_cast<size_t>(count));
  const auto json = Json::parse(bytes, [](int depth, auto, auto&) {
    if (depth > 8) throw std::invalid_argument("Invalid conform request depth");
    return true;
  });
  TakeConformRequest request;
  for (const auto& entry : boundedArray(json, "anchors", pointLimit))
    request.anchors.push_back({unsignedField(entry, "takeFrame"), entry.at("projectFrame").get<double>()});
  for (const auto& entry : boundedArray(json, "settings", pointLimit))
    request.settings.push_back({unsignedField(entry, "takeFrame"), entry.at("transposeSemitones").get<double>()});
  for (const auto& entry : boundedArray(json, "effects", 16)) {
    const auto& params = entry.at("params");
    request.effects.push_back({entry.at("id").get<std::string>(), entry.at("enabled").get<bool>(),
        params.at("manualOffsetSemitones").get<double>(), params.at("preserveFormants").get<bool>()});
  }
  const auto rate = unsignedField(json, "outputRate");
  if (rate < 8000 || rate > 192000) throw std::invalid_argument("Invalid conform output rate");
  request.outputRate = static_cast<uint32_t>(rate);
  request.songDurationProjectFrames = unsignedField(json, "songDurationProjectFrames");
  request.startPositionSec = json.at("startPositionSec").get<double>();
  request.userOffsetSec = json.at("userOffsetSec").get<double>();
  return request;
}

int failure(const char* reason) {
  std::cout << "{\"protocol\":1,\"ok\":false,\"reason\":\"" << reason << "\"}\n";
  return 1;
}
}

int conformVoiceTake(int argc, char** argv) {
  if (argc != 5) return failure("invalid-command");
  try {
    const auto request = readRequest(argv[4]);
    const auto result = conformTakeFile(argv[2], argv[3], request);
    std::cout << "{\"protocol\":1,\"ok\":true,\"durationFrames\":" << result.durationFrames
              << ",\"sampleRate\":" << request.outputRate << "}\n";
    return 0;
  } catch (const TakeConformError& error) {
    return failure(takeConformFailureCode(error.code()));
  } catch (const std::exception&) {
    return failure("invalid-request");
  }
}

int recoverVoiceTake(int argc, char** argv) {
  if (argc != 3) return failure("invalid-command");
  try {
    const auto path = takeConformFilePath(argv[2]);
    if (!std::filesystem::is_regular_file(std::filesystem::symlink_status(path)))
      return failure("invalid-take");
    const auto result = TakeWriter::recover(argv[2]);
    if (!result.error.empty()) return failure("recovery-error");
    std::cout << "{\"protocol\":1,\"ok\":true,\"frames\":" << result.frames
              << ",\"sampleRate\":" << result.sampleRate << "}\n";
    return 0;
  } catch (const std::exception&) {
    return failure("recovery-error");
  }
}
}
