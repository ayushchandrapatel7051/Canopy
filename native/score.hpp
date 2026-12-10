#pragma once

#include <cfloat>
#include <cmath>
#include <cstddef>

namespace wildfire {

constexpr unsigned plane_count = 7;

#ifdef __CUDACC__
#define WILDFIRE_HD __host__ __device__
#else
#define WILDFIRE_HD
#endif

WILDFIRE_HD inline float clamp(float value, float low, float high) {
    return value < low ? low : (value > high ? high : value);
}

WILDFIRE_HD inline float observed_or(float value, float low, float high, float neutral) {
    return value >= low && value <= high ? value : neutral;
}

WILDFIRE_HD inline float score_cell(const float* planes, std::size_t cells, std::size_t cell) {
    const float baseline = planes[cell];
    if (!(baseline >= -FLT_MAX && baseline <= FLT_MAX)) {
        return nanf("");
    }

    const float moisture = observed_or(planes[cells + cell], 0.0f, 1.0f, 0.15f);
    const float temperature = observed_or(planes[2 * cells + cell], -80.0f, 65.0f, 25.0f);
    const float humidity = observed_or(planes[3 * cells + cell], 0.0f, 100.0f, 50.0f);
    const float wind = observed_or(planes[4 * cells + cell], 0.0f, 120.0f, 2.0f);
    const float slope = observed_or(planes[5 * cells + cell], 0.0f, 90.0f, 10.0f);
    const float rain = observed_or(planes[6 * cells + cell], 0.0f, 2000.0f, 0.0f);

    const float logit = baseline
        + 4.0f * (0.15f - moisture)
        + 0.03f * (temperature - 25.0f)
        + 0.012f * (50.0f - humidity)
        + 0.08f * (clamp(wind, 0.0f, 25.0f) - 2.0f)
        + 0.015f * (clamp(slope, 0.0f, 45.0f) - 10.0f)
        - 0.025f * clamp(rain, 0.0f, 80.0f);
    return 1.0f / (1.0f + expf(-clamp(logit, -40.0f, 40.0f)));
}

#undef WILDFIRE_HD

}  // namespace wildfire
