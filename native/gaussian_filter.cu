#include "device_buffer.cuh"
#include "gaussian_filter.hpp"

#include <algorithm>
#include <cstdio>
#include <limits>

namespace {

template<bool vertical>
__global__ void gaussian_pass(const double* input, double* output, const double* weights,
    std::size_t rows, std::size_t cols, int radius) {
    const auto first = static_cast<std::size_t>(blockIdx.x) * blockDim.x + threadIdx.x;
    const auto stride = static_cast<std::size_t>(blockDim.x) * gridDim.x;
    for (auto cell = first; cell < rows * cols; cell += stride) {
        output[cell] = wildfire::gaussian_cell<vertical>(input, weights, rows, cols, cell, radius);
    }
}

void write_error(char* error, std::size_t capacity, const char* operation, const char* detail) {
    if (error && capacity) {
        std::snprintf(error, capacity, "%s: %s", operation, detail);
    }
}

bool check(cudaError_t status, const char* operation, char* error, std::size_t capacity) {
    if (status == cudaSuccess) {
        return true;
    }
    write_error(error, capacity, operation, cudaGetErrorString(status));
    return false;
}

}  // namespace

extern "C" int wildfire_gaussian_smooth(const double* input, double* output,
    std::size_t rows, std::size_t cols, const double* weights, int radius,
    char* error, std::size_t error_capacity) {
    if (error && error_capacity) {
        error[0] = '\0';
    }
    constexpr auto max_elements = std::numeric_limits<std::size_t>::max() / sizeof(double);
    if (!input || !output || !weights || !rows || !cols || rows > max_elements / cols ||
        radius < 0 || static_cast<std::size_t>(radius) > (max_elements - 1) / 2) {
        write_error(error, error_capacity, "Gaussian filter", "invalid grid, buffers, or radius");
        return 2;
    }

    int device_count = 0;
    if (!check(cudaGetDeviceCount(&device_count), "CUDA device discovery", error, error_capacity)) {
        return 1;
    }
    if (!device_count) {
        write_error(error, error_capacity, "CUDA device discovery", "no visible CUDA device");
        return 1;
    }

    const auto cells = rows * cols;
    const auto weight_count = 2 * static_cast<std::size_t>(radius) + 1;
    const auto grid_bytes = cells * sizeof(double);
    wildfire::DeviceBuffer<double> device_input;
    wildfire::DeviceBuffer<double> device_intermediate;
    wildfire::DeviceBuffer<double> device_weights;
    if (!check(device_input.allocate(cells), "CUDA grid allocation", error, error_capacity) ||
        !check(device_intermediate.allocate(cells), "CUDA intermediate allocation", error, error_capacity) ||
        !check(device_weights.allocate(weight_count), "CUDA weight allocation", error, error_capacity) ||
        !check(cudaMemcpy(device_input.pointer, input, grid_bytes, cudaMemcpyHostToDevice),
            "CUDA grid transfer", error, error_capacity) ||
        !check(cudaMemcpy(device_weights.pointer, weights, weight_count * sizeof(double), cudaMemcpyHostToDevice),
            "CUDA weight transfer", error, error_capacity)) {
        return 2;
    }

    constexpr std::size_t threads = 256;
    const auto blocks = static_cast<unsigned>(std::min<std::size_t>((cells - 1) / threads + 1, 65535));
    gaussian_pass<true><<<blocks, threads>>>(
        device_input.pointer, device_intermediate.pointer, device_weights.pointer, rows, cols, radius);
    if (!check(cudaGetLastError(), "CUDA vertical Gaussian pass", error, error_capacity)) {
        return 2;
    }
    gaussian_pass<false><<<blocks, threads>>>(
        device_intermediate.pointer, device_input.pointer, device_weights.pointer, rows, cols, radius);
    if (!check(cudaGetLastError(), "CUDA horizontal Gaussian pass", error, error_capacity) ||
        !check(cudaMemcpy(output, device_input.pointer, grid_bytes, cudaMemcpyDeviceToHost),
            "CUDA Gaussian execution and output transfer", error, error_capacity)) {
        return 2;
    }
    return 0;
}
