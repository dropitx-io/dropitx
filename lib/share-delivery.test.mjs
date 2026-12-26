import { test } from "node:test";
import assert from "node:assert/strict";
import { getGroupFileDelivery, getShareDelivery, SERVER_READ_LIMIT } from "./share-delivery.ts";

test("media is played from the API whatever its size", () => {
  for (const mimeType of ["video/mp4", "audio/mpeg", "image/png", "application/pdf", "Video/MP4; codecs=avc1"]) {
    assert.equal(getShareDelivery({ mimeType, fileSize: 1000 }), "media", mimeType);
    assert.equal(getShareDelivery({ mimeType, fileSize: 500 * 1024 * 1024 }), "media", mimeType);
  }
});

test("another file is read by the server only up to the limit", () => {
  assert.equal(getShareDelivery({ mimeType: "text/markdown", fileSize: SERVER_READ_LIMIT }), "server");
  assert.equal(getShareDelivery({ mimeType: "text/markdown", fileSize: SERVER_READ_LIMIT + 1 }), "text");
  assert.equal(getShareDelivery({ mimeType: "application/zip", fileSize: SERVER_READ_LIMIT + 1 }), "download");
  // What the API will not serve inline is never a player.
  assert.equal(getShareDelivery({ mimeType: "image/svg+xml", fileSize: SERVER_READ_LIMIT + 1 }), "download");
  assert.equal(getShareDelivery({ mimeType: "video/x-matroska", fileSize: SERVER_READ_LIMIT + 1 }), "download");
});

test("a file with no recorded size is never read by the server", () => {
  // Early uploads saved no size, so such a file can be of any size.
  for (const fileSize of [null, undefined]) {
    assert.equal(getShareDelivery({ mimeType: "text/html", fileSize }), "text");
    assert.equal(getShareDelivery({ mimeType: "application/zip", fileSize }), "download");
    assert.equal(getShareDelivery({ mimeType: "video/mp4", fileSize }), "media");
  }
  // A recorded size of zero is a size.
  assert.equal(getShareDelivery({ mimeType: "text/html", fileSize: 0 }), "server");
});

test("a group tab leaves reveal and unlocked files to their own flows", () => {
  const video = { mime_type: "video/mp4", file_size: 61_040_403, has_password: false, burn_after_reading: false, one_time_download: false };
  assert.equal(getGroupFileDelivery(video, false), "media");
  assert.equal(getGroupFileDelivery({ ...video, burn_after_reading: true }, false), null);
  assert.equal(getGroupFileDelivery({ ...video, one_time_download: true }, false), null);
  assert.equal(getGroupFileDelivery({ ...video, has_password: true }, true), null);
  // The owner of a protected file has no typed password: the sign-in reads it.
  assert.equal(getGroupFileDelivery({ ...video, has_password: true }, false), "media");
  assert.equal(getGroupFileDelivery({ ...video, mime_type: "text/markdown", file_size: 10 }, false), null);
});
