#pragma once

#include <cstddef>

namespace wildfire {

#ifdef __CUDACC__
#define WILDFIRE_HD __host__ __device__
#else
#define WILDFIRE_HD
#endif

template<bool vertical>
WILDFIRE_HD inline double gaussian_cell(const double* input, const double* weights,
    std::size_t rows, std::size_t cols, std::size_t cell, int radius) {
    const std::size_t axis_extent = vertical ? rows : cols;
    const std::size_t position = vertical ? cell / cols : cell % cols;
    const std::size_t stride = vertical ? cols : 1;
    const auto left = static_cast<int>(position < static_cast<std::size_t>(radius) ? position : radius);
    const auto remaining = axis_extent - 1 - position;
    const auto right = static_cast<int>(remaining < static_cast<std::size_t>(radius) ? remaining : radius);

    // The omitted taps multiply constant zero outside the image.
    auto index = cell - static_cast<std::size_t>(left) * stride;
    const auto first_tap = static_cast<std::size_t>(radius - left);
    const auto last_tap = static_cast<std::size_t>(radius) + right;
    double sum = 0.0;
    for (auto tap = first_tap; tap <= last_tap; ++tap, index += stride) {
        sum += weights[tap] * input[index];
    }
    return sum;
}

#undef WILDFIRE_HD

}  // namespace wildfire
