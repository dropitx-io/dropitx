/**
 * The one place the export touches the DOM: click a download anchor for the
 * blob, and revoke the object URL once the download has started. The URL is
 * also revoked at once when the page hides or the vault closes
 * (use-vault-export calls revokeSavedBlob for both).
 */

let live: string | null = null;

export function revokeSavedBlob(): void {
  if (live !== null) {
    URL.revokeObjectURL(live);
    live = null;
  }
}

export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  live = url;
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    if (live === url) revokeSavedBlob();
  }, 1000);
}
