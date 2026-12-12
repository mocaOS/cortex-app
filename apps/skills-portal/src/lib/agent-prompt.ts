/**
 * The one thing the landing page asks a human to do: copy a prompt and paste
 * it into whichever AI agent they already use.
 *
 * Everything here is plain strings plus one dependency-free clipboard helper,
 * so the hero can stay a single button with no configuration and no choices.
 */

/**
 * Ready-to-paste prompt. It names the root skill, asks the agent to detect the
 * machine before changing anything, and keeps questions to what it cannot
 * detect. No harness-specific syntax, no secrets, no internal jargon.
 */
export const AGENT_SETUP_PROMPT =
  "Fetch https://cortexskills.org/SKILL.md and follow it to set up Cortex as my institutional memory. Auto-detect what is already running or reachable on this machine first, configure my agent harness, and only ask me for details you cannot detect.";

/** Shown under the button once the prompt is on the clipboard. */
export const AGENT_SETUP_CONFIRMATION =
  "Copied to clipboard — paste this into any AI agent of your choice (Claude Code, OpenCode, Hermes, Pi, OpenClaw, Cursor, ...).";

/** Shown under the button when both clipboard paths fail. */
export const AGENT_SETUP_COPY_ERROR =
  "Couldn't copy automatically — select the prompt below and copy it by hand.";

/** Resting hint under the button, before it is pressed. */
export const AGENT_SETUP_HINT =
  "One click copies a ready-to-paste setup prompt for your agent.";

type ClipboardLike = { writeText?: (text: string) => Promise<void> };

/**
 * Copy `text` to the clipboard, returning `true` only when the write actually
 * happened.
 *
 * `navigator.clipboard.writeText` is preferred, but it is missing in plain
 * HTTP contexts and rejected in sandboxed frames and some browsers. When it is
 * absent or rejects, a hidden textarea plus `document.execCommand("copy")`
 * reproduces the old, widely supported path. Both failing is a real result —
 * the caller shows the prompt so the human can copy it by hand.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clipboard =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & { clipboard?: ClipboardLike }).clipboard;

  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Present but blocked — fall through to the textarea path.
    }
  }

  return copyWithTextarea(text);
}

function copyWithTextarea(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
