"""Run the real WordPress REST test in a disposable Playground with a mocked bot."""
import json
from pathlib import Path
import subprocess
import tempfile
import argparse

parser = argparse.ArgumentParser()
parser.add_argument("playground_cli", help="Path to an installed wp-playground-cli executable")
args = parser.parse_args()
root = Path(__file__).resolve().parent.parent
with tempfile.TemporaryDirectory(prefix="messenger-wp-fixture-") as temp:
    fixture = Path(temp)
    output = fixture / "checks"
    output.mkdir()
    (output / "allow-synthetic").touch()
    plugin = "twt-messenger/texan-messenger-bridge.php"
    plugin_root = "/wordpress/wp-content/plugins/"
    blueprint = {"steps": [
        {"step": "mkdir", "path": plugin_root + "twt-messenger"},
        {"step": "writeFile", "path": plugin_root + plugin,
         "data": (root / "wordpress/texan-messenger-bridge.php").read_text()},
        {"step": "activatePlugin", "pluginPath": plugin},
        {"step": "runPHP", "code": (root / "test/wp-rest-fixture.php").read_text()}
    ]}
    config = fixture / "blueprint.json"
    config.write_text(json.dumps(blueprint))
    subprocess.run([args.playground_cli, "run-blueprint", "--php", "8.4", "--wp", "6.9",
                    "--site-url", "https://wp-fixture.invalid", "--mount", str(output) + ":/checks",
                    "--blueprint", str(config)], check=True)
    print((output / "result.json").read_text())
