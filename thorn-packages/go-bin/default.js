const version = thorn.version
// Previous Go release used only to break the self-hosting cycle.
export default thorn.build({
  name: "go-bin",
  version,
  source: {
    url: `https://dl.google.com/go/go${version}.${thorn.platform}.tar.gz`,
  },
  script: `
    mkdir -p "$out/share/licenses/go-bin"
    cp -R bin lib pkg src VERSION go.env LICENSE "$out/"
    cp LICENSE "$out/share/licenses/go-bin/"
  `,
})
