"""Initial local binding. Run once as the receiving Windows user. No secrets printed."""
from pathlib import Path
import os
import secrets
import subprocess
from exchange import pack, credentials

def new_file(path, data):
    with path.open("xb") as f:
        f.write(data)

if __name__=="__main__":
    base=Path.home()/".source-intake"
    folder=base/"exchange-keys"
    reader=base/"remote-reader.json"
    if reader.exists() or folder.exists():
        raise SystemExit("Existing installation detected. Stopped without replacing the binding.")
    if os.name!="nt":
        raise SystemExit("Provision on receiving Windows PC.")
    principal=subprocess.check_output(["whoami"],text=True).strip()
    def protect(p,directory=False):
        subprocess.run(["icacls",str(p),"/inheritance:r","/grant:r",principal+(": (OI)(CI)F".replace(" ","") if directory else ":F")],stdout=subprocess.DEVNULL,check=True)
    folder.mkdir(parents=True)
    protect(folder,True)
    pin=secrets.token_urlsafe(14)
    roles,config,binding=credentials(pin)
    new_file(folder/"发布绑定.sib",binding)
    new_file(folder/"发布口令.txt",pin.encode())
    new_file(folder/"roles.json",pack(roles))
    private=folder/"reader.tmp"
    new_file(private,pack(config))
    protect(private)
    private.rename(reader)
    print("Local reader and encrypted writer binding created.")
