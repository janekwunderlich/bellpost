import { execFileSync } from "node:child_process"

let remote = process.argv[2]
if (!remote) {
  try {
    remote = execFileSync("git", ["remote", "get-url", "origin"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    console.error(
      "Provide the public repository URL, e.g. npm run deploy:button -- https://github.com/OWNER/bellpost",
    )
    process.exit(1)
  }
}
const match = remote
  .replace(/\.git\/?$/, "")
  .match(
    /^(?:https:\/\/|git@)(github\.com|gitlab\.com)[/:]([a-zA-Z0-9_-][\w.-]*(?:\/[a-zA-Z0-9_-][\w.-]*)+)\/?$/,
  )
if (!match) {
  console.error("Expected a GitHub or GitLab repository URL without credentials.")
  process.exit(1)
}
const url = "https://deploy.workers.cloudflare.com/?url=https://" + match[1] + "/" + match[2]
console.log("[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](" + url + ")")
