// Renders a module with the original libopenmpt as raw interleaved stereo float32, for comparison with this port.
//
// Build against a libopenmpt 0.8.11 source tree built with "make STATIC_LIB=1 SHARED_LIB=0":
//   g++ -O1 -I<libopenmpt> tools/render-reference.cpp <libopenmpt>/bin/libopenmpt.a -o render-reference
// Usage: render-reference <module> <output> <rate> <filter length> <seconds> <separation %> <repeat count>

#include <libopenmpt/libopenmpt.hpp>

#include <algorithm>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <sstream>
#include <vector>

int main(int argc, char **argv) {
	if(argc != 8) return 2;
	const int rate = std::atoi(argv[3]);
	std::ifstream input(argv[1], std::ios::binary);
	std::ostringstream log;
	openmpt::module mod(input, log);
	mod.set_render_param(openmpt::module::RENDER_INTERPOLATIONFILTER_LENGTH, std::atoi(argv[4]));
	mod.set_render_param(openmpt::module::RENDER_STEREOSEPARATION_PERCENT, std::atoi(argv[6]));
	mod.set_repeat_count(std::atoi(argv[7]));
	std::ofstream output(argv[2], std::ios::binary);
	std::vector<float> buffer(4096 * 2);
	for(long left = std::atol(argv[5]) * rate; left > 0;) {
		const std::size_t count = mod.read_interleaved_stereo(rate, std::min(left, 4096L), buffer.data());
		if(!count) break;
		output.write(reinterpret_cast<const char *>(buffer.data()), count * 2 * sizeof(float));
		left -= count;
	}
	std::cout << mod.get_metadata("type") << '\t' << mod.get_metadata("tracker") << '\n';
}
