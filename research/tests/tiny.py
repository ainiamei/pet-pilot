"""Build a disposable random Llama for CPU training and GGUF conversion checks."""

import json
import sys
from pathlib import Path

from sentencepiece import SentencePieceProcessor, SentencePieceTrainer
from tokenizers import Tokenizer, models, pre_tokenizers
from transformers import LlamaConfig, LlamaForCausalLM, PreTrainedTokenizerFast


def prepare(folder: Path) -> None:
    """Generate synthetic token ids and a two-layer model entirely offline."""
    base = folder / "base"
    base.mkdir(exist_ok=True)
    SentencePieceTrainer.train(
        sentence_iterator=iter(["user assistant sop part ok inspect"]),
        model_prefix=str(base / "tokenizer"),
        vocab_size=290,
        byte_fallback=True,
        hard_vocab_limit=False,
        pad_id=3,
        minloglevel=2,
    )
    raw = SentencePieceProcessor(model_file=str(base / "tokenizer.model"))
    unigram = Tokenizer(
        models.Unigram(
            [(raw.id_to_piece(i), raw.get_score(i)) for i in range(raw.vocab_size())],
            unk_id=0,
            byte_fallback=True,
        )
    )
    unigram.pre_tokenizer = pre_tokenizers.Metaspace()
    tokenizer = PreTrainedTokenizerFast(
        tokenizer_object=unigram,
        unk_token="<unk>",
        bos_token="<s>",
        eos_token="</s>",
        pad_token="<pad>",
        chat_template="{% for m in messages %}{{m.role}} {{m.content}} {% endfor %}{% if add_generation_prompt %}assistant {% endif %}",
    )
    base = folder / "base"
    tokenizer.save_pretrained(base)
    model = LlamaForCausalLM(
        LlamaConfig(
            vocab_size=len(tokenizer),
            hidden_size=64,
            intermediate_size=128,
            num_attention_heads=4,
            num_hidden_layers=2,
            num_key_value_heads=2,
            max_position_embeddings=8192,
        )
    )
    model.save_pretrained(base)
    (folder / "sessions.jsonl").write_text(
        json.dumps(
            {
                "messages": [
                    {"role": "user", "content": "sop part"},
                    {"role": "assistant", "content": "inspect part ok"},
                ]
            }
        )
        + "\n"
    )


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
