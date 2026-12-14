// A short clip may already be wholly buffered in the media process even
// after the server revokes access. Detach every source, then reset the decoder.
export function stopVideo(element: HTMLVideoElement) {
  element.pause();
  element.removeAttribute('src');
  element.removeAttribute('poster');
  element.querySelectorAll('source').forEach(source=>source.remove());
  element.load();
}
