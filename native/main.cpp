#include "score.hpp"

#ifdef WILDFIRE_HAS_CUDA
#include "cuda_backend.hpp"
#endif

#include <array>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

namespace {

struct Options {
    std::string backend = "auto";
    std::string input;
    std::string output;
};

Options parse_args(int argc, char** argv) {
    Options options;
    for (int arg = 1; arg < argc; ++arg) {
        const std::string name = argv[arg];
        if (arg + 1 == argc) {
            throw std::runtime_error("Missing value for " + name);
        }
        const std::string value = argv[++arg];
        if (name == "--backend") {
            options.backend = value;
        } else if (name == "--input") {
            options.input = value;
        } else if (name == "--output") {
            options.output = value;
        } else {
            throw std::runtime_error("Unknown argument " + name);
        }
    }
    if (options.backend != "auto" && options.backend != "cpu" && options.backend != "cuda") {
        throw std::runtime_error("Backend must be auto, cpu, or cuda");
    }
    if (options.input.empty() || options.output.empty()) {
        throw std::runtime_error(
            "Usage: susceptibility [--backend auto|cpu|cuda] --input FILE --output FILE");
    }
    return options;
}

std::vector<float> read_input(const std::string& path, std::size_t& cells) {
    static_assert(sizeof(float) == 4 && std::numeric_limits<float>::is_iec559);
    const std::uint16_t byte_order = 1;
    if (*reinterpret_cast<const unsigned char*>(&byte_order) != 1) {
        throw std::runtime_error("The binary grid format requires a little-endian host");
    }

    std::ifstream input(path, std::ios::binary | std::ios::ate);
    if (!input) {
        throw std::runtime_error("Could not open input grid");
    }
    const auto file_size = input.tellg();
    input.seekg(0);
    std::array<std::uint32_t, 3> header{};
    constexpr auto header_bytes = sizeof(header);
    if (!input.read(reinterpret_cast<char*>(header.data()), header_bytes) ||
        header[0] != 0x31534657U || header[1] == 0 || header[2] == 0) {
        throw std::runtime_error("Invalid WFS1 grid header");
    }

    const auto cell_count = static_cast<std::uint64_t>(header[1]) * header[2];
    constexpr auto bytes_per_cell = wildfire::plane_count * sizeof(float);
    const auto payload_bytes = static_cast<std::streamoff>(file_size)
        - static_cast<std::streamoff>(header_bytes);
    if (payload_bytes < 0 || cell_count > std::numeric_limits<std::size_t>::max() / bytes_per_cell ||
        static_cast<std::uint64_t>(payload_bytes) % bytes_per_cell != 0 ||
        static_cast<std::uint64_t>(payload_bytes) / bytes_per_cell != cell_count) {
        throw std::runtime_error("Payload size does not match the grid dimensions");
    }

    cells = static_cast<std::size_t>(cell_count);
    std::vector<float> planes(cells * wildfire::plane_count);
    if (!input.read(reinterpret_cast<char*>(planes.data()), payload_bytes)) {
        throw std::runtime_error("Could not read input grid");
    }
    return planes;
}

bool try_cuda(const std::vector<float>& planes, std::vector<float>& scores, std::string& error) {
#ifdef WILDFIRE_HAS_CUDA
    return wildfire::score_cuda(planes.data(), scores.data(), scores.size(), error);
#else
    (void)planes;
    (void)scores;
    error = "This executable was built without CUDA";
    return false;
#endif
}

}  // namespace

int main(int argc, char** argv) {
    try {
        const auto options = parse_args(argc, argv);
        std::size_t cells = 0;
        const auto planes = read_input(options.input, cells);
        std::vector<float> scores(cells);

        std::string cuda_error;
        const bool used_cuda = options.backend != "cpu" && try_cuda(planes, scores, cuda_error);
        if (!used_cuda) {
            if (options.backend == "cuda") {
                throw std::runtime_error(cuda_error);
            }
            for (std::size_t cell = 0; cell < cells; ++cell) {
                scores[cell] = wildfire::score_cell(planes.data(), cells, cell);
            }
        }

        std::ofstream output(options.output, std::ios::binary | std::ios::trunc);
        output.write(reinterpret_cast<const char*>(scores.data()), cells * sizeof(float));
        output.close();
        if (!output) {
            throw std::runtime_error("Could not write output grid");
        }

        std::cout << "{\"backend\":\"" << (used_cuda ? "cuda" : "cpu")
                  << "\",\"cells\":" << cells << "}\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
