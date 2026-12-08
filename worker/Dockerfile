# Custom worker-comfyui image for OpenVenice.
# The stock runpod/worker-comfyui:5.11.0-base image ships ComfyUI
# 0.34.0, which predates Qwen-Image 2.1 support (the core node
# TextEncodeQwenImage21 arrived in ComfyUI 0.37.0). This image keeps
# the stock worker (handler, start scripts, model-path config) and
# only upgrades the ComfyUI checkout inside it.
FROM runpod/worker-comfyui:5.11.0-base

ARG COMFYUI_VERSION=0.47.4

# Upgrade the ComfyUI checkout (installed by comfy-cli as a git clone).
RUN cd /comfyui \
 && git fetch --depth 1 origin tag "v${COMFYUI_VERSION}" \
 && git checkout "v${COMFYUI_VERSION}"

# Mirror the upgraded ComfyUI's dependencies into the launch venv
# (/opt/venv), following the base image's own approach: torch is
# already installed there as a cu128 build and satisfies the bare
# `torch` requirement, so it is left untouched; transformers and
# huggingface-hub keep the base image's safety pins.
RUN uv pip install -r /comfyui/requirements.txt \
 && for r in /comfyui/custom_nodes/*/requirements.txt; do \
      [ -f "$r" ] && uv pip install -r "$r" || true; \
    done \
 && uv pip install "transformers>=4.50.3,<5" "huggingface-hub<1.0"

# Build-time smoke test, same as the base image: start ComfyUI on CPU
# so a startup-breaking dependency fails the build, not a live worker.
RUN cd /comfyui && timeout 300 python main.py --quick-test-for-ci --cpu
