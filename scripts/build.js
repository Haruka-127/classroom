const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { build } = require("esbuild");
const { globSync } = require("glob");
const { ZipFile } = require("yazl");
const entryPoints = globSync("./src/**/*.ts");

const config = {
  entryPoints,
  outdir: "./dist",
  platform: "node",
  minify: true,
  bundle: true,
};

(async () => {
  try {
    await build({ ...config });

    // images folder copy
    fs.mkdirSync("./dist/images", { recursive: true });
    const images = fs.readdirSync("./images");
    for (const image of images) {
      fs.copyFileSync(`./images/${image}`, `./dist/images/${image}`);
    }

    fs.copyFileSync("./manifest.json", "./dist/manifest.json");

    fs.mkdirSync("./dist/firefox", { recursive: true });

    // Copy manifest.json to firefox directory
    fs.copyFileSync("./manifest.json", "./dist/firefox/manifest.json");

    // Modify the copied manifest.json
    const data = fs.readFileSync("./dist/firefox/manifest.json", "utf8");
    const manifest = JSON.parse(data);
    manifest.browser_specific_settings = {
      gecko: {
        id: "minagishl@icloud.com",
      },
    };
    manifest.background = {
      scripts: ["background.js"],
    };
    // Remove the run_at key
    const { run_at, ...contentScript } = manifest.content_scripts[0];
    manifest.content_scripts[0] = contentScript;
    fs.writeFileSync(
      "./dist/firefox/manifest.json",
      JSON.stringify(manifest, null, 2),
      "utf8",
    );

    // Copy all files except manifest.json to firefox
    const files = fs.readdirSync("./dist");
    for (const file of files) {
      if (file !== "firefox" && file !== "manifest.json" && file !== "images") {
        fs.copyFileSync(`./dist/${file}`, `./dist/firefox/${file}`);
      }
    }

    // images folder copy
    fs.mkdirSync("./dist/firefox/images", { recursive: true });
    const firefoxImages = fs.readdirSync("./images");
    for (const image of firefoxImages) {
      fs.copyFileSync(`./images/${image}`, `./dist/firefox/images/${image}`);
    }

    // Create a zip file
    const firefoxDir = "./dist/firefox";
    const archive = new ZipFile();
    archive.on("error", (error) => archive.outputStream.destroy(error));
    for (const name of globSync("**/*", { cwd: firefoxDir, dot: true }).sort()) {
      const file = path.join(firefoxDir, name);
      if (fs.statSync(file).isDirectory()) {
        archive.addEmptyDirectory(name);
      } else {
        archive.addFile(file, name, { compressionLevel: 9 });
      }
    }
    const writeZip = pipeline(
      archive.outputStream,
      fs.createWriteStream("./dist/firefox.zip"),
    );
    archive.end();
    await writeZip;

    fs.rmSync(firefoxDir, { recursive: true });
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  }
})();
