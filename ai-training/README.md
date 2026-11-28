# JARVIS AI Training Workspace

This branch contains a staged, Colab-oriented model adaptation workflow. It does not train on arbitrary web pages or videos and does not claim a model is trained before a real GPU run produces verifiable artifacts.

## Architecture

1. A pretrained instruction model supplies broad language capability.
2. The existing Knowledge pipeline retrieves reviewed, current facts.
3. LoRA/QLoRA SFT teaches repeatable JARVIS behavior and structured edit proposals.
4. Existing deterministic media tools perform edits after server validation and user review.

The existing provider, edit-plan validator, media engine, visual analysis, knowledge, learning, and Android Companion remain the production foundations. Read docs/JARVIS_HYBRID_AI_ARCHITECTURE.md for boundaries and limitations.

## Start here

Open notebooks/JARVIS_Hybrid_Master_Training.ipynb on this branch in Colab. Begin with the hardware audit stage. Mount Drive through the official Google prompt. Review model_candidates.json and current official model terms before choosing a model. Training requires a measured eligible CUDA GPU, an immutable model revision, and reviewed source-separated data. Free Colab GPU access is not guaranteed.

The existing notebooks/00_hardware_and_drive_audit.ipynb remains available for hardware and Drive setup by itself. Modular notebooks 01 through 07 cover candidate selection, source approval, dataset splits, editing examples, QLoRA, evaluation, and adapter release checks.

## Data and artifacts

Read DATASET_GOVERNANCE.md. Keep private data, checkpoints, adapters, and evaluation outputs in private Google Drive. GitHub contains only code, schemas, and small authored smoke fixtures. The starter examples are not enough to train a useful model. Unknown source rights, secrets, private conversations, and unapproved media must be excluded.

## Local checks

The CPU-safe dataset validator and unit tests require Python 3.11 or newer. Run `python ai-training/scripts/dataset_factory.py validate ai-training/datasets/starter/general.jsonl` and `python -m unittest discover -s ai-training/tests -v`. GitHub Actions validates notebook JSON, authored JSONL, Python syntax, and the dataset tests. GPU training is not run in CI.

## Live verification (2026-11-28)

A connected free Colab Tesla T4 run completed hardware and Drive checks. The recorded environment was Python 3.13.16, PyTorch 2.14.1+cu130, CUDA available, 14.56 GiB VRAM, 12.67 GiB RAM, and 112.53 GiB free runtime disk. The Drive folder/write-read probe passed. The refreshed report is saved at `MyDrive/JARVIS_AI/runs/hardware_reports/latest.json`.

The starter dataset validator returned two valid unique authored smoke records from two source groups. These records are fixtures, not a training corpus.

The selected baseline candidate was `Qwen/Qwen2.5-1.5B-Instruct`, pinned to immutable revision `989aa7980e4cf806f80c7fef2b1adb7bc71aa306`. The model loaded on the T4 and performed real inference. Its first edit proposal used unsupported operation names and was rejected. After narrowing the generation prompt to the supported contract, the model returned a schema-valid `set_scene_transition` plan. JARVIS normalized and applied that plan to a safe two-scene fixture: the target transition changed from `slide` to `fade`, and an assertion confirmed the input project remained unchanged.

Evidence was written to private Drive:
- `MyDrive/JARVIS_AI/runs/logs/baseline_safe_edit_plan.json` records the model revision, runtime, safe project, and raw baseline generation.
- `MyDrive/JARVIS_AI/runs/logs/model_generated_safe_edit_plan.json` records the schema-valid model plan, Node exit code 0, and validation/execution result.

These checks establish that baseline inference and the tested safe edit-plan path work in this Colab run. They do not establish broad model quality or production readiness.

## Honest release status

No training was run. No training checkpoint, resumable checkpoint, LoRA adapter, held-out evaluation, or trained model exists. Training is deferred because the Drive corpus contains only two smoke fixtures; a sufficiently large, curated, consented or otherwise licensed, and human-reviewed source-separated dataset has not been supplied. Do not train on the smoke fixtures.

No production endpoint was deployed. The Vercel PR preview was reported Ready but redirected to sign-in, so live deployment health could not be tested. A release manifest defaults to deployment disabled. Read the training, evaluation, recovery, deployment, and Android guides under docs/.
