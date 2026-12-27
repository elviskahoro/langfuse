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


def _redis_address() -> str | None:
    # modal-redis scales to zero when idle (no min_containers; see
    # bristol-ventures python/modal-redis/modal_app.py). Calling ping
    # cold-starts it if needed and returns its current tunnel address;
    # the Dict fallback covers a failed wake (redis paths degrade when
    # REDIS_CONNECTION_STRING is unset, see deploy/modal/README.md).
    try:
        redis_cls = modal.Cls.from_name("modal-redis", "Redis", environment_name="main")
        return redis_cls().ping.remote()
    except Exception as exc:  # noqa: BLE001 - wake is best-effort, Dict may still hold a live address
        print(f"modal-redis wake failed, falling back to Dict address: {exc!r}", flush=True)
        return modal.Dict.from_name("modal-redis-meta").get("address")


def _runtime_env(extra: dict) -> dict:
    # DOCKER_BUILD=1 is for `next build` only: at runtime it switches off env validation,
    # which also skips defaults and transforms (for example LANGFUSE_LOG_PROPAGATED_HEADERS).
    env = {**os.environ, **extra}
    env.pop("DOCKER_BUILD", None)
    # modal-redis publishes its tunnel address (it changes on every restart).
    address = _redis_address()
    if address:
        env["REDIS_CONNECTION_STRING"] = f"redis://{address}"
    return env


# No min_containers: scale to zero when idle. Pinning 1 kept a warm container billed
# 24/7 and drew Modal's "Inactive warm function" warnings (MSG-3188) whenever the
# UI/SDK went a day without a request. First request after idle pays the cold start
# (web_server startup_timeout=300 covers next start); scaledown_window keeps it warm
# for 610s after traffic.
@app.function(**COMMON, cpu=2, memory=4096, timeout=3600, scaledown_window=610)
@modal.concurrent(max_inputs=100)
@modal.web_server(3000, startup_timeout=300)
def web():
    env = _runtime_env({"PORT": "3000", "HOSTNAME": "0.0.0.0"})
    subprocess.Popen(["pnpm", "--filter", "web", "exec", "next", "start", "-p", "3000", "-H", "0.0.0.0"], env=env, cwd="/app")


@app.cls(**COMMON, cpu=2, memory=4096, timeout=24 * 3600, scaledown_window=3600)
class Worker:
    """Keeps the BullMQ-style consumers running: enter starts node on cold start.

    No min_containers (scale to zero): nothing calls Worker methods remotely,
    so the scheduled keep_worker below invokes status every 5 minutes. Each
    call cold-starts a container if one is not running (enter restarts node)
    and resets the 3600s scaledown window. Real invocations also retire
    Modal's "Inactive warm function" warning, which fired for this class by
    design under min_containers=1 (MSG-3188/MSG-3192).
    """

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


# Nothing else invokes Worker, and a long-lived worker container outlasts
# modal-redis's scaledown_window: without periodic pings redis scales down
# under the running node consumers (ECONNREFUSED loops in worker logs).
# Every 5 minutes: cold-start Worker if down (enter restarts node) and ping
# modal-redis to reset its scaledown window.
@app.function(**COMMON, cpu=1, memory=1024, timeout=600, schedule=modal.Period(minutes=5))
def keep_worker():
    print(f"keep_worker: worker status={Worker().status.remote()} redis={_redis_address()}", flush=True)
