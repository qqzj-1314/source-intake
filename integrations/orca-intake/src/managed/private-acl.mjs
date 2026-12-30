import {execFileSync} from 'node:child_process'
import {lstatSync, realpathSync} from 'node:fs'
import {isAbsolute, join, parse, resolve} from 'node:path'

// When icacls itself cannot start, use the Windows ACL API on exactly the
// same private directory or new binding file. Never fall back on a normal
// denial. No shell interpolation or executable search for the object path.
const protect = [
  "$ErrorActionPreference='Stop'",
  '$p=$env:ORCA_PRIVATE_BINDING',
  '$dir=$env:ORCA_PRIVATE_DIRECTORY -eq "1"',
  '$id=[System.Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$type=[System.Security.Principal.SecurityIdentifier]',
  '$item=if($dir){[IO.DirectoryInfo]::new($p)}else{[IO.FileInfo]::new($p)}',
  'if(!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)){throw "target"}',
  '$acl=$item.GetAccessControl([Security.AccessControl.AccessControlSections]"Owner,Access")',
  'if(!$acl.GetOwner($type).Equals($id)){throw "owner"}',
  '$acl.SetAccessRuleProtection($true,$false)',
  'foreach($r in $acl.GetAccessRules($true,$false,$type)){if(!$r.IdentityReference.Equals($id) -or $r.AccessControlType -ne "Allow"){throw "explicit rule"}}',
  '$flags=if($dir){[Security.AccessControl.InheritanceFlags]"ContainerInherit,ObjectInherit"}else{[Security.AccessControl.InheritanceFlags]::None}',
  '$rule=[Security.AccessControl.FileSystemAccessRule]::new($id,"FullControl",$flags,"None","Allow")',
  '$acl.SetAccessRule($rule)',
  '$item.SetAccessControl($acl)',
  '$check=$item.GetAccessControl([Security.AccessControl.AccessControlSections]"Owner,Access")',
  '$rules=$check.GetAccessRules($true,$true,$type)',
  'if(!$check.AreAccessRulesProtected -or !$check.GetOwner($type).Equals($id) -or $rules.Count -ne 1){throw "verify"}',
  '$r=$rules[0]',
  'if(!$r.IdentityReference.Equals($id) -or $r.IsInherited -or $r.AccessControlType -ne "Allow" -or $r.FileSystemRights -ne "FullControl" -or $r.InheritanceFlags -ne $flags -or $r.PropagationFlags -ne "None"){throw "access"}',
  '[Console]::Write("verified")'
].join(';')
export function protectBinding(targetPath, isDir) {
  const root=process.env.SystemRoot
  const target=resolve(targetPath)
  if(process.platform!=='win32'||!root||!isAbsolute(root)||!isAbsolute(targetPath)||target===parse(target).root||
     realpathSync.native(target).toLowerCase()!==target.toLowerCase())throw Error('target')
  const before=lstatSync(target,{bigint:true})
  if(before.isSymbolicLink()||(isDir?!before.isDirectory():!before.isFile()||before.nlink!==1n))throw Error('type')
  const system=join(root,'System32')
  const result=execFileSync(join(system,'WindowsPowerShell','v1.0','powershell.exe'),
    ['-NoLogo','-NonInteractive','-NoProfile','-Command',protect],{
      windowsHide:true,timeout:12000,cwd:system,encoding:'utf8',stdio:['ignore','pipe','pipe'],
      env:{SystemRoot:root,WINDIR:root,Path:system,TEMP:process.env.TEMP,TMP:process.env.TMP,
        ORCA_PRIVATE_BINDING:target,ORCA_PRIVATE_DIRECTORY:isDir?'1':'0'}})
  const after=lstatSync(target,{bigint:true})
  if(result!=='verified'||before.dev!==after.dev||before.ino!==after.ino||after.isSymbolicLink())throw Error('verification')
}
