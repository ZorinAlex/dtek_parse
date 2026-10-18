// Bumps the package version and pushes the Docker image to Docker Hub.
// Usage: npm run release [-- patch|minor|major]   (default: patch)
const { execSync } = require("child_process");

const IMAGE = "zorinalex/light_schedule";
const PLATFORM = "linux/amd64";

const bump = process.argv[2] || "patch";
const run = (cmd) => execSync(cmd, { stdio: "inherit" });

run(`npm version ${bump} --no-git-tag-version`);
const { version } = require("../package.json");

console.log(`\nReleasing ${IMAGE}:${version} (${PLATFORM})\n`);
run(
  `docker buildx build --platform ${PLATFORM} -t ${IMAGE}:latest -t ${IMAGE}:${version} --push .`
);
console.log(`\nPushed ${IMAGE}:latest and ${IMAGE}:${version}`);
