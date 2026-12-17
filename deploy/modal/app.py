"""Langfuse on Modal: web + worker, Postgres on Neon, ClickHouse on Hotdata,
queues on modal-bullmq, objects on a Modal Volume.

    modal secret create langfuse --from-dotenv .env.modal     # see README
    modal deploy deploy/modal/app.py

Image builds from the `modal-deploy` branch of the fork (bullmq aliased to modal-bullmq).
"""
import os
import subprocess

import modal

REPO = os.environ.get("LANGFUSE_REPO", "https://github.com/elviskahoro/langfuse.git")
REF = os.environ.get("LANGFUSE_REF", "modal-deploy")

app = modal.App("langfuse")
storage = modal.Volume.from_name("langfuse-storage", create_if_missing=True, version=2)
secret = modal.Secret.from_name("langfuse")

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("git", "curl", "ca-certificates", "xz-utils", "build-essential", "python3", "pkg-config", "libssl-dev", "protobuf-compiler", "cmake")
    .run_commands(
        "curl -fsSL https://nodejs.org/dist/v26.0.0/node-v26.0.0-linux-x64.tar.xz | tar -xJ -C /usr/local --strip-components=1",
        "npm install -g turbo@2.11.14 pnpm@12.23.0",
        # packages/native is a Rust (napi-rs) addon.
        "curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal",
    )
    .env({"PATH": "/root/.cargo/bin:/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin"})
    .env({"DOCKER_BUILD": "1", "NEXT_MANUAL_SIG_HANDLE": "true", "CI": "1", "NEXT_TELEMETRY_DISABLED": "1"})
    .run_commands(
        f"git clone --depth 1 -b {REF} {REPO} /app",
        "cd /app && pnpm install --no-frozen-lockfile",
        "cd /app && NODE_OPTIONS=--max-old-space-size=14000 turbo run build --filter=web --filter=worker",
        gpu=None,
    )
    .workdir("/app")
)

COMMON = dict(
    image=image,
    secrets=[secret],
    volumes={"/data": storage},
    # Neon and Hotdata are external, so the only local state is the Volume.
)


@app.function(**COMMON, cpu=2, memory=4096, timeout=3600, min_containers=1, scaledown_window=600)
@modal.concurrent(max_inputs=100)
@modal.web_server(3000, startup_timeout=300)
def web():
    env = {**os.environ, "PORT": "3000", "HOSTNAME": "0.0.0.0"}
    subprocess.Popen(["pnpm", "--filter", "web", "exec", "next", "start", "-p", "3000", "-H", "0.0.0.0"], env=env, cwd="/app")


@app.function(**COMMON, cpu=2, memory=4096, timeout=24 * 3600, min_containers=1)
def worker():
    # BullMQ-style consumers must stay up; Modal restarts this function after the timeout.
    subprocess.run(["node", "worker/dist/index.js"], cwd="/app", check=False)
