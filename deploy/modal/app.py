"""Langfuse on Modal: web + worker, Postgres on Neon, ClickHouse on Hotdata,
queues on modal-bullmq, objects on a Modal Volume.

    modal secret create langfuse --from-dotenv .env.modal     # see README
    modal deploy deploy/modal/app.py

Image builds from the `modal-deploy` branch of the fork (bullmq aliased to modal-bullmq).
"""
import os
import subprocess

import modal


app = modal.App("langfuse")
storage = modal.Volume.from_name("langfuse-storage", create_if_missing=True, version=2)
secret = modal.Secret.from_name("langfuse")

# The image is built on RWX (.rwx/image.yml) and pushed to Cloudflare's registry. The registry
# password is short-lived, so deploy.sh refreshes the `cf-registry` secret before each deploy.
IMAGE_REF = os.environ.get("LANGFUSE_IMAGE", "unset")  # only read at deploy time; registry.cloudflare.com/<account>/langfuse-modal:<sha12>
registry_secret = modal.Secret.from_name("cf-registry")  # refreshed by deploy.sh
image = modal.Image.from_registry(IMAGE_REF, secret=registry_secret, add_python="3.12").workdir("/app")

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
    # modal-redis publishes its tunnel address (it changes on every restart) in a Dict.
    address = modal.Dict.from_name("modal-redis-meta").get("address")
    if address:
        env["REDIS_CONNECTION_STRING"] = f"redis://{address}"
    return env


@app.function(**COMMON, cpu=2, memory=4096, timeout=3600, min_containers=1, scaledown_window=610)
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
