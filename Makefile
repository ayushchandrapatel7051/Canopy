CXX ?= c++
NVCC ?= nvcc
BUILD_DIR ?= build
CXXFLAGS ?= -O3 -Wall -Wextra -Wpedantic
NVCCFLAGS ?= -O3

CUDA ?= $(if $(shell command -v $(NVCC) 2>/dev/null),1,0)
ifeq ($(CUDA),1)
BACKEND = cuda
SMOOTHING_TARGET = $(BUILD_DIR)/libwildfire_smoothing.so
else ifeq ($(CUDA),0)
BACKEND = cpu
else
$(error CUDA must be 0 or 1)
endif

.PHONY: all cpu cuda clean FORCE
all: $(BUILD_DIR)/susceptibility $(SMOOTHING_TARGET)

cpu:
	$(MAKE) CUDA=0 all

cuda:
	$(MAKE) CUDA=1 all

$(BUILD_DIR)/susceptibility: $(BUILD_DIR)/susceptibility-$(BACKEND) FORCE
	@cmp -s $< $@ || { cp $< $@.tmp && mv $@.tmp $@; }

$(BUILD_DIR)/susceptibility-cpu: native/main.cpp native/score.hpp | $(BUILD_DIR)
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -std=c++17 $< $(LDFLAGS) -o $@

$(BUILD_DIR)/susceptibility-cuda: native/main.cpp native/cuda_backend.cu native/cuda_backend.hpp native/device_buffer.cuh native/score.hpp | $(BUILD_DIR)
	$(NVCC) -std=c++17 $(NVCCFLAGS) -DWILDFIRE_HAS_CUDA native/main.cpp native/cuda_backend.cu -o $@

$(BUILD_DIR)/libwildfire_smoothing.so: native/gaussian_filter.cu native/gaussian_filter.hpp native/device_buffer.cuh | $(BUILD_DIR)
	$(NVCC) -std=c++17 $(NVCCFLAGS) --shared -Xcompiler=-fPIC $< -o $@

$(BUILD_DIR):
	mkdir -p $@

clean:
	rm -f $(BUILD_DIR)/susceptibility $(BUILD_DIR)/susceptibility-cpu $(BUILD_DIR)/susceptibility-cuda $(BUILD_DIR)/libwildfire_smoothing.so

FORCE:
