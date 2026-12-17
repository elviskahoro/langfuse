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

def _sha(repo: str, ref: str) -> str:
    return subprocess.run(["git", "ls-remote", repo, ref], capture_output=True, text=True, check=True).stdout.split()[0]


# Pinning to commits keeps Modal's layer cache honest: a new commit rebuilds the layer.
LANGFUSE_SHA = _sha(REPO, REF)
BULLMQ_SHA = _sha("https://github.com/elviskahoro/modal-bullmq.git", "main")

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
        f"git clone {REPO} /app && cd /app && git checkout {LANGFUSE_SHA}",
        f"cd /app && sed -i 's#modal-bullmq\\#main#modal-bullmq\\#{BULLMQ_SHA}#' pnpm-workspace.yaml",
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


def _runtime_env(extra: dict) -> dict:
    # DOCKER_BUILD=1 is for `next build` only: at runtime it switches off env validation,
    # which also skips defaults and transforms (for example LANGFUSE_LOG_PROPAGATED_HEADERS).
    env = {**os.environ, **extra}
    env.pop("DOCKER_BUILD", None)
    return env


@app.function(**COMMON, cpu=2, memory=4096, timeout=3600, min_containers=1, scaledown_window=606)
@modal.concurrent(max_inputs=100)
@modal.web_server(3000, startup_timeout=300)
def web():
    env = _runtime_env({"PORT": "3000", "HOSTNAME": "0.0.0.0"})
    subprocess.Popen(["pnpm", "--filter", "web", "exec", "next", "start", "-p", "3000", "-H", "0.0.0.0"], env=env, cwd="/app")


@app.cls(**COMMON, cpu=2, memory=4096, timeout=24 * 3600, min_containers=1, scaledown_window=3600)
class Worker:
    """Keeps the BullMQ-style consumers running: a warm container starts node on enter."""

    @modal.enter()
    def start(self):
        print("worker: starting node", flush=True)
        self.proc = subprocess.Popen(["node", "worker/dist/index.js"], cwd="/app", env=_runtime_env({}))

    @modal.method()
    def status(self) -> int | None:
        return self.proc.poll()

    @modal.exit()
    def stop(self):
        self.proc.terminate()
