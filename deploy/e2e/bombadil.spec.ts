// Default Bombadil properties and actions for fuzzing the running Langfuse web app.
import { weighted } from "@antithesishq/bombadil/browser";
import {
  back,
  clicks,
  inputs,
  reload,
  scroll,
  waitOnce,
} from "@antithesishq/bombadil/browser/defaults/actions";

export {
  noHttpErrorCodes,
  noUnhandledPromiseRejections,
} from "@antithesishq/bombadil/browser/defaults/properties";

export const explore = weighted([
  [100, clicks],
  [30, inputs],
  [10, scroll],
  // Fallback so a page with nothing interactive yet (still hydrating) is not a dead end.
  [1, reload],
  [1, back],
  [1, waitOnce],
]);
