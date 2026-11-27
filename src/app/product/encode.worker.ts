/// <reference lib="webworker" />
// CPU encode worker of the product (product-ui design D4). The whole job is `handleEncodeRequest`
// (tested in Node): the CPU quadtree encoder of src/core on every plane.
import { handleEncodeRequest, type EncodeRequest } from "./encodejob";

self.onmessage = (e: MessageEvent<EncodeRequest>) => {
  self.postMessage(handleEncodeRequest(e.data));
};
