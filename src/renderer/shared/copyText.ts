export async function copyText(text: string): Promise<void> {
  if (window.pilotAPI?.copyText) {
    await window.pilotAPI.copyText(text);
  } else {
    await navigator.clipboard.writeText(text);
  }
}
