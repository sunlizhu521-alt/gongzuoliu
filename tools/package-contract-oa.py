from argparse import ArgumentParser
import json
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo


APP_FILES = (
    'README.md', 'assistant.html', 'assistant.js', 'contract-assistant.mjs',
    'contract-document.mjs', 'contract-form.mjs', 'contract-input.mjs',
    'contract-review.mjs', 'contract.example.json', 'draft-receipts.mjs', 'oa-browser.mjs',
    'package.json', 'package-lock.json',
)
PROGRAM = '程序文件'
MAC = ('Mac免安装版', '启动合同评审.command', '启动合同评审.command',
       'macos-arm64', 'node-macos.tar.xz', '.oa-installed-lock.json')
WINDOWS = ('Windows免安装版', 'Start-Contract-Review.cmd', '双击启动合同OA.cmd',
           'windows-x64', 'node-win-x64.7z', '.oa-installed-lock.win.json')


def dependency_files(directory, lock):
    files = {}
    for key, entry in lock['packages'].items():
        if not key or entry.get('optional'):
            continue
        package = directory / key.removeprefix('node_modules/')
        metadata = json.loads((package / 'package.json').read_bytes())
        if entry['version'] != metadata['version']:
            raise ValueError(f'{key} 的版本与 package-lock.json 不一致')
        for file in sorted(package.rglob('*')):
            if file.is_file() and not file.is_symlink():
                if file.suffix == '.node':
                    raise ValueError(f'{key} 含有平台相关的原生模块')
                files[f'node_modules/{file.relative_to(directory).as_posix()}'] = file
    return files


def oa_settings(value):
    url = urlsplit(value)
    if not url.hostname or url.scheme not in ('http', 'https') or url.username or url.password:
        raise ValueError('OA 地址必须是带协议的普通站点地址')
    return json.dumps({'oaUrl': f'{url.scheme}://{url.netloc}/'}, ensure_ascii=False).encode()


def build(repo, options, common, dependencies, platform):
    label, source_launcher, launcher, runtime, node_archive, stamp = platform
    runtime_dir = options.runtimes / runtime
    destination = options.output / f'OA合同评审-{label}.zip'
    starter = ZipInfo(launcher)
    starter.external_attr = 0o100755 << 16
    starter_data = (repo / source_launcher).read_text(encoding='utf-8')
    if platform == WINDOWS:
        starter_data = starter_data.replace('\n', '\r\n')
    directions = (f'合同 OA {label}\n\n完整解压 ZIP 后，双击外层的「{launcher}」。\n'
                  '首次启动会自动准备运行环境。用本人 OA 账号登录。\n'
                  '程序保存草稿，由经办人复核后提交。\n')
    with ZipFile(destination, 'w', compression=ZIP_DEFLATED, compresslevel=9) as archive:
        archive.writestr(starter, starter_data, compress_type=ZIP_DEFLATED)
        archive.writestr(f'{PROGRAM}/', '')
        for name, content in common.items():
            archive.writestr(f'{PROGRAM}/{name}', content)
        for name, file in dependencies.items():
            archive.write(file, f'{PROGRAM}/{name}')
        archive.writestr(f'{PROGRAM}/node_modules/{stamp}', common['package-lock.json'])
        archive.writestr(f'{PROGRAM}/打开方法.txt', directions.encode('utf-8-sig'))
        if options.oa_url:
            archive.writestr(f'{PROGRAM}/local/assistant-settings.json', oa_settings(options.oa_url))
        archive.write(runtime_dir / 'LICENSE', f'{PROGRAM}/runtime/{runtime}/LICENSE')
        archive.write(runtime_dir / node_archive, f'{PROGRAM}/runtime/{runtime}/{node_archive}',
                      compress_type=ZIP_STORED)
    with ZipFile(destination) as archive:
        if archive.testzip() or {name.split('/')[0] for name in archive.namelist()} != {launcher, PROGRAM}:
            raise ValueError(f'{label}的压缩包结构或内容校验失败')
        for name, content in common.items():
            if archive.read(f'{PROGRAM}/{name}') != content:
                raise ValueError(f'{label}的{name}与共用源码不一致')
    return destination


def main():
    parser = ArgumentParser(description='用同一份源码及依赖打包合同 OA 双平台版本')
    parser.add_argument('--runtimes', type=Path, required=True)
    parser.add_argument('--dependencies', type=Path, required=True, help='npm ci --omit=optional 生成的 node_modules')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--oa-url')
    options = parser.parse_args()
    repo = Path(__file__).resolve().parents[1]
    common = {name: (repo / name).read_bytes() for name in APP_FILES}
    dependencies = dependency_files(options.dependencies, json.loads(common['package-lock.json']))
    options.output.mkdir(parents=True, exist_ok=True)
    for platform in (MAC, WINDOWS):
        print(build(repo, options, common, dependencies, platform))


if __name__ == '__main__':
    main()
