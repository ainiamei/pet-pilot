const source = 'https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/52d6c8ffea26cc873ac5ad116f8631268d7eb503/';

module.exports = [
  ['models/vision.gguf', source + 'Qwen3VL-2B-Instruct-Q4_K_M.gguf',
    '089d75c52f4b7ffc56ba998ffc50aae89fcafc755f9e7208aacca281dca6c2ae'],
  ['models/vision-projector.gguf', source + 'mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf',
    'f9a68fabba69c3b81e153367b2c7521030b0fa8bb0de400c9599c8e6725f9c82'],
  ['licenses/Qwen3-VL-2B.txt', 'https://raw.githubusercontent.com/QwenLM/Qwen3-VL/e8c6dfbe0472e567b1bedc7640f550e0e506429f/LICENSE',
    'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4']
];
