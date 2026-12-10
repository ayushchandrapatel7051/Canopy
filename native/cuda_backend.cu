#include "cuda_backend.hpp"
#include "device_buffer.cuh"
#include "score.hpp"

#include <algorithm>
#include <cuda_runtime.h>

namespace wildfire {
namespace {

__global__ void susceptibility_kernel(const float* planes, float* scores, std::size_t cells) {
    const auto first = static_cast<std::size_t>(blockIdx.x) * blockDim.x + threadIdx.x;
    const auto stride = static_cast<std::size_t>(blockDim.x) * gridDim.x;
    for (std::size_t cell = first; cell < cells; cell += stride) {
        scores[cell] = score_cell(planes, cells, cell);
    }
}

bool check(cudaError_t status, const char* operation, std::string& error) {
    if (status == cudaSuccess) {
        return true;
    }
    error = std::string(operation) + ": " + cudaGetErrorString(status);
    return false;
}

}  // namespace

bool score_cuda(const float* planes, float* scores, std::size_t cells, std::string& error) {
    int device_count = 0;
    if (!check(cudaGetDeviceCount(&device_count), "CUDA device discovery", error)) {
        return false;
    }
    if (device_count == 0) {
        error = "No CUDA device is available";
        return false;
    }

    const auto score_bytes = cells * sizeof(float);
    const auto input_bytes = score_bytes * plane_count;
    DeviceBuffer<float> input;
    DeviceBuffer<float> output;
    if (!check(input.allocate(cells * plane_count), "CUDA input allocation", error) ||
        !check(output.allocate(cells), "CUDA output allocation", error) ||
        !check(cudaMemcpy(input.pointer, planes, input_bytes, cudaMemcpyHostToDevice),
               "CUDA input transfer", error)) {
        return false;
    }

    constexpr std::size_t threads = 256;
    const auto blocks = std::min<std::size_t>((cells - 1) / threads + 1, 65535);
    susceptibility_kernel<<<static_cast<unsigned>(blocks), threads>>>(
        input.pointer, output.pointer, cells);
    if (!check(cudaGetLastError(), "CUDA kernel launch", error)) {
        return false;
    }
    return check(cudaMemcpy(scores, output.pointer, score_bytes, cudaMemcpyDeviceToHost),
                 "CUDA kernel execution and output transfer", error);
}

}  // namespace wildfire
