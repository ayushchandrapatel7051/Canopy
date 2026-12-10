#pragma once

#include <cstddef>
#include <string>

namespace wildfire {

bool score_cuda(const float* planes, float* scores, std::size_t cells, std::string& error);

}  // namespace wildfire
