// Copies text for a Copy button. Tries the browser's clipboard first; some
// windows refuse it (an unfocused tab, an older embedded browser), so it then
// selects the text in a hidden box and asks the browser to copy that. Client
// only. Answers false when neither worked, so the caller never claims a copy
// that did not happen.

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused: fall through to the second way.
  }

  try {
    const box = document.createElement("textarea");
    box.value = text;
    box.setAttribute("readonly", "");
    box.style.position = "fixed";
    box.style.opacity = "0";
    document.body.appendChild(box);
    box.select();
    const copied = document.execCommand("copy");
    box.remove();
    return copied;
  } catch {
    return false;
  }
}
