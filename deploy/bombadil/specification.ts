// Properties and actions for exploring the Langfuse UI. Run: deploy/bombadil/run.sh (see README.md)
import { weighted } from "@antithesishq/bombadil/browser";
import { registerCustomAction, actions } from "@antithesishq/bombadil/browser";
import {
  clicks,
  inputs,
  scroll,
} from "@antithesishq/bombadil/browser/defaults/actions";

export {
  noHttpErrorCodes,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

const PROJECT = "e2e-proj";

// React-controlled inputs ignore plain `.value =`; use the native setter.
const setValue = (input: HTMLInputElement, value: string) => {
  input.focus();
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
    input,
    value,
  );
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

// Fill the sign-in form with the seeded user (LANGFUSE_INIT_USER_*) when it is shown.
const fillLogin = registerCustomAction(
  "fillLogin",
  async (document, _window) => {
    const email = document.querySelector<HTMLInputElement>("input[type=email]");
    const password = document.querySelector<HTMLInputElement>("input[type=password]");
    if (!email || !password) throw new Error("login form not found");
    setValue(email, "e2e@example.com");
    setValue(password, "e2e-password-123");
    // Submit so one action reaches the authenticated pages.
    const submit = Array.from(document.querySelectorAll("button")).find((b) =>
      /sign in/i.test(b.textContent ?? ""),
    );
    if (!submit) throw new Error("sign-in button not found");
    submit.click();
  },
);

// Jump between the main project pages.
const goTo = registerCustomAction(
  "goTo",
  async (_document, window, path: string) => {
    window.location.assign(path);
  },
);

const fixtureActions = actions(() => [
  fillLogin(),
  goTo(`/project/${PROJECT}/traces`),
  goTo(`/project/${PROJECT}/observations`),
  goTo(`/project/${PROJECT}/sessions`),
  goTo(`/project/${PROJECT}/prompts`),
  goTo(`/project/${PROJECT}/datasets`),
  goTo(`/project/${PROJECT}/settings`),
]);

export const explore = weighted([
  [100, clicks],
  [30, inputs],
  [40, fixtureActions],
  [10, scroll],
]);
