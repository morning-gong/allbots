import { userInfo } from "node:os";

// Local CLI authority comes from access to the private project and its explicit owner gates;
// the OS username is audit metadata, not a credential. Windows libuv may fail to retrieve it.
export function localActor() {
  try {
    return userInfo().username;
  } catch (error) {
    const info = (error as { info?: { syscall?: string; code?: string } }).info;
    if (info?.syscall === "uv_os_get_passwd" && info.code === "ENOMEM") return "local CLI (OS identity unavailable)";
    throw error;
  }
}
