/** Composes the single inline client script from its modules. */

import { CLIENT_CORE } from "./core.ts";
import { CLIENT_ASOF } from "./asof.ts";
import { CLIENT_MEDIA } from "./media.ts";
import { CLIENT_OKF } from "./okf.ts";
import { CLIENT_GRAPH } from "./graph.ts";
import { CLIENT_PROVENANCE } from "./provenance.ts";
import { CLIENT_CURATOR } from "./curator.ts";
import { CLIENT_RECALL } from "./recall.ts";
import { CLIENT_AUDIT } from "./audit.ts";
import { CLIENT_INGEST } from "./ingest.ts";
import { CLIENT_GRAPH_BUILD } from "./graph-build.ts";
import { CLIENT_INIT } from "./init.ts";

export const INSPECTOR_CLIENT_JS = [
  CLIENT_CORE,
  CLIENT_ASOF,
  CLIENT_MEDIA,
  CLIENT_OKF,
  CLIENT_GRAPH,
  CLIENT_PROVENANCE,
  CLIENT_CURATOR,
  CLIENT_RECALL,
  CLIENT_AUDIT,
  CLIENT_INGEST,
  CLIENT_GRAPH_BUILD,
  CLIENT_INIT,
].join("\n");
