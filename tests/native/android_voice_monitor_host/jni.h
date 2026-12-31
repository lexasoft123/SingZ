#pragma once

#include <algorithm>
#include <cstdint>
#include <vector>

// The host probe uses the bridge's two primitive-array return shapes.
#define JNIEXPORT
#define JNICALL
using jlong = int64_t;
using jdouble = double;
using jfloat = float;
using jint = int32_t;
using jsize = int32_t;
using jboolean = uint8_t;
using jobject = void*;
using jlongArray = jlong*;
using jdoubleArray = jdouble*;
inline constexpr jboolean JNI_TRUE = 1;
inline constexpr jboolean JNI_FALSE = 0;

struct JNIEnv {
  jlongArray NewLongArray(jsize size) {
    longs.resize(size);
    return longs.data();
  }
  jdoubleArray NewDoubleArray(jsize size) {
    doubles.resize(size);
    return doubles.data();
  }
  void SetLongArrayRegion(jlongArray array, jsize offset, jsize size, const jlong* values) {
    std::copy_n(values, size, array + offset);
  }
  void SetDoubleArrayRegion(jdoubleArray array, jsize offset, jsize size, const jdouble* values) {
    std::copy_n(values, size, array + offset);
  }

 private:
  std::vector<jlong> longs;
  std::vector<jdouble> doubles;
};
