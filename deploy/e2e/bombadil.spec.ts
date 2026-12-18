// Default Bombadil properties and actions for fuzzing the running Langfuse web app.
import { weighted } from "@antithesishq/bombadil/browser";
import {
  clicks,
  inputs,
  scroll,
} from "@antithesishq/bombadil/browser/defaults/actions";

export {
  noHttpErrorCodes,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

export const explore = weighted([
  [100, clicks],
  [30, inputs],
  [10, scroll],
]);
