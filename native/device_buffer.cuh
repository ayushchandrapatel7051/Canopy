#pragma once

#include <cstddef>
#include <cuda_runtime.h>

namespace wildfire {

template<typename Value>
class DeviceBuffer {
public:
    DeviceBuffer() = default;
    DeviceBuffer(const DeviceBuffer&) = delete;
    DeviceBuffer& operator=(const DeviceBuffer&) = delete;

    ~DeviceBuffer() {
        if (pointer) {
            cudaFree(pointer);
        }
    }

    cudaError_t allocate(std::size_t count) {
        return cudaMalloc(&pointer, count * sizeof(Value));
    }

    Value* pointer = nullptr;
};

}  // namespace wildfire
