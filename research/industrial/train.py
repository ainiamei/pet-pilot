"""Single-process offline LoRA SFT. Only the approved completion carries loss."""

import json
import math
import os
import sys
from pathlib import Path

os.environ.update(
    HF_HUB_OFFLINE="1",
    HF_DATASETS_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
    TOKENIZERS_PARALLELISM="false",
    WANDB_DISABLED="true",
)


def encode(tokenizer, messages: list[dict[str, str]]) -> dict[str, list[int]]:
    """Fail closed if a chat template truncates or rewrites the user prefix."""
    if [m["role"] for m in messages] != ["user", "assistant"]:
        raise ValueError("Unexpected trace")
    prefix = tokenizer.apply_chat_template(
        messages[:1], tokenize=False, add_generation_prompt=True, enable_thinking=False
    )
    tokens = tokenizer.encode(prefix, add_special_tokens=False)
    target = tokenizer.encode(messages[-1]["content"], add_special_tokens=False)
    if (
        not target
        or len(tokens) + len(target) + 1 > 8192
        or tokenizer.eos_token_id is None
    ):
        raise ValueError("Invalid or oversized training example")
    target.append(tokenizer.eos_token_id)
    return {
        "input_ids": tokens + target,
        "completion_mask": [0] * len(tokens) + [1] * len(target),
    }


def train(base: Path, folder: Path, steps: int, budget: int) -> None:
    """Fit a PEFT adapter on local safetensors. Do not save the base model."""
    import torch
    from datasets import Dataset
    from peft import LoraConfig
    from transformers import (
        AutoConfig,
        AutoModelForCausalLM,
        AutoModelForImageTextToText,
        AutoTokenizer,
    )
    from trl import SFTConfig, SFTTrainer

    tokenizer = AutoTokenizer.from_pretrained(base, local_files_only=True)
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token
    rows = [
        encode(tokenizer, json.loads(line)["messages"])
        for line in (folder / "sessions.jsonl").read_text(encoding="utf-8").splitlines()
    ]
    # Random sampling with batch size 1. Reserve for the longest possible batch.
    bound = max(len(r["input_ids"]) for r in rows) * steps
    if bound > budget:
        raise ValueError("Training would exceed remaining token budget")
    (folder / "train-reservation").write_text(str(bound))
    gpu = torch.cuda.is_available()
    bf16 = gpu and torch.cuda.is_bf16_supported()
    config = AutoConfig.from_pretrained(base, local_files_only=True)
    loader = (
        AutoModelForImageTextToText
        if hasattr(config, "vision_config")
        else AutoModelForCausalLM
    )
    model = loader.from_pretrained(
        base,
        local_files_only=True,
        use_safetensors=True,
        dtype=torch.bfloat16 if bf16 else torch.float32,
    )
    model.config.use_cache = False
    lora = LoraConfig(
        r=8,
        lora_alpha=16,
        target_modules=r".*self_attn\.(q_proj|v_proj)",
        task_type="CAUSAL_LM",
        bias="none",
    )
    trainer = SFTTrainer(
        model=model,
        processing_class=tokenizer,
        train_dataset=Dataset.from_list(rows),
        args=SFTConfig(
            output_dir=str(folder / "fit"),
            learning_rate=1e-4,
            max_steps=steps,
            per_device_train_batch_size=1,
            gradient_accumulation_steps=1,
            max_length=8192,
            gradient_checkpointing=gpu,
            completion_only_loss=True,
            report_to="none",
            save_strategy="no",
            use_cpu=not gpu,
            bf16=bf16,
            fp16=False,
            seed=42,
            logging_strategy="no",
            disable_tqdm=True,
            include_num_input_tokens_seen=True,
        ),
        peft_config=lora,
    )
    result = trainer.train()
    if not math.isfinite(result.training_loss) or result.training_loss <= 0:
        raise RuntimeError("Unusable training loss")
    trainer.model.save_pretrained(folder / "peft", safe_serialization=True)
    # llama.cpp reads PEFT's generated model card into GGUF metadata. Local
    # training paths and dataset tags must stay in the experiment workspace.
    (folder / "peft" / "README.md").unlink(missing_ok=True)
    config_path = folder / "peft" / "adapter_config.json"
    peft_config = json.loads(config_path.read_text())
    peft_config["base_model_name_or_path"] = "intovo-local-base"
    config_path.write_text(json.dumps(peft_config))
    (folder / "fit.json").write_text(
        json.dumps(
            {
                "loss": result.training_loss,
                "steps": steps,
                "tokens": trainer.state.num_input_tokens_seen,
            },
            allow_nan=False,
        )
    )


if __name__ == "__main__":
    train(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]))
