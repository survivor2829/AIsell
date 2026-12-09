declare module "original-fs" {
  export * from "node:fs";
  import * as fs from "node:fs";
  export default fs;
}
