/** Composes the single inline client script from its modules. */

import { CLIENT_CORE } from "./core.ts";
import { CLIENT_ASOF } from "./asof.ts";
import { CLIENT_MEDIA } from "./media.ts";
import { CLIENT_OKF } from "./okf.ts";
import { CLIENT_DOCUMENTS } from "./documents.ts";
import { CLIENT_GRAPH } from "./graph.ts";
import { CLIENT_WORKSHOP } from "./workshop.ts";
import { CLIENT_KEYS } from "./keys.ts";
import { CLIENT_PROVENANCE } from "./provenance.ts";
import { CLIENT_CURATOR } from "./curator.ts";
import { CLIENT_RECALL } from "./recall.ts";
import { CLIENT_AUDIT } from "./audit.ts";
import { CLIENT_GOVERNANCE } from "./governance.ts";
import { CLIENT_JOBS } from "./jobs.ts";
import { CLIENT_QUESTIONS } from "./questions.ts";
import { CLIENT_INIT } from "./init.ts";

export const INSPECTOR_CLIENT_JS = [
  CLIENT_CORE,
  CLIENT_ASOF,
  CLIENT_MEDIA,
  CLIENT_OKF,
  CLIENT_DOCUMENTS,
  CLIENT_GRAPH,
  CLIENT_WORKSHOP,
  CLIENT_KEYS,
  CLIENT_PROVENANCE,
  CLIENT_CURATOR,
  CLIENT_RECALL,
  CLIENT_AUDIT,
  CLIENT_GOVERNANCE,
  CLIENT_JOBS,
  CLIENT_QUESTIONS,
  CLIENT_INIT,
].join("\n");
