#!/usr/bin/env python3
"""Synthetic offline safety tests; real-source acceptance is recorded separately."""
import hashlib
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
ROOT = Path(os.environ.get('MBOT_HERMES_TEST_FRAMEWORK', str(Path(__file__).resolve().parent.parent)))
loader = importlib.util.spec_from_file_location('hermes_import', ROOT / 'ops/hermes-import.py')
migration = importlib.util.module_from_spec(loader); loader.loader.exec_module(migration)
NODE = shutil.which('node')


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='mbot-hermes-test-', dir='/tmp')
        self.base = Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)
        previous_mask = os.umask(0o077)
        self.addCleanup(os.umask, previous_mask)
        self.spec = {'schemaVersion': 1, 'memoryMaxChars': 3500, 'evaluationCount': 60, 'identities': []}
        self.hook_marker = self.base / 'unexpected-hook'
        self.secret = 'disposable-fixture-credential-0123456789'
        for identity in ('alpha', 'beta'):
            profile = self.base / identity / 'profile'; profile.mkdir(parents=True)
            workspace = self.base / identity / 'workspace'; workspace.mkdir()
            docs = ('# Fixture facts\n\n' + '\n'.join('Fact %02d: %s keeps this individual preference private, with documented source and scope.' % (n, identity) for n in range(40)) + '\n')
            (profile / 'facts.md').write_text(docs)
            (profile / 'SOUL.md').write_text('# Identity\nUse the current protocol.\nAPI_KEY: ' + self.secret + '\n[[old-link]]\n')
            (profile / '.env').write_text('export API_KEY = "' + self.secret + '" # fixture\n')
            (profile / 'config.yaml').write_text('token: ' + self.secret + '\n')
            (workspace / 'shared-origin.md').write_text('# Overlap\nSame original material does not grant shared memory access.\n')
            con = sqlite3.connect(profile / 'state.db')
            con.executescript('create table sessions(id text primary key, source text); create table messages(id integer primary key, session_id text, role text, content text, active integer, _compressed_summary integer); create table custom_state(id integer, payload blob);')
            con.execute('insert into sessions values (?,?)', (identity + '-old-session', 'telegram-private'))
            con.execute('insert into messages values (1,?,?,?,?,?)', (identity + '-old-session', 'user', self.secret + ' old history', 0, 1))
            con.execute('insert into custom_state values (1,?)', (b'\x00\x01\xff',)); con.commit(); con.close()
            for repo in (workspace, workspace / 'nested'):
                repo.mkdir(exist_ok=True)
                (repo / 'history.md').write_text('Historical committed private material ' + self.secret + '\n')
                self.git(repo, 'init', '-q'); self.git(repo, 'add', '.'); self.git(repo, 'commit', '-qm', 'fixture history')
                self.git(repo, 'branch', 'retained-branch')
                # An unreferenced object and reflog must be retained too.
                self.git(repo, 'hash-object', '-w', '--stdin', input=b'unreachable private history')
                (repo / '.git/config').write_text((repo / '.git/config').read_text() + '\n[include]\n path = /this-file-must-not-be-read\n[core]\n fsmonitor = touch ' + str(self.hook_marker) + '\n[remote "private"]\n url = https://fixture:' + self.secret + '@example.invalid/project\n')
                (repo / '.git/hooks').mkdir(exist_ok=True)
                (repo / '.git/hooks/pre-commit').write_text('#!/bin/sh\ntouch ' + str(self.hook_marker) + '\n')
                (repo / '.git/hooks/pre-commit').chmod(0o700)
            self.spec['identities'].append({'id': identity, 'profile': str(profile), 'workspace': str(workspace),
                'expectedCounts': {'sessions': 1, 'messages': 1}, 'documents': [
                    {'root': 'profile', 'path': 'facts.md', 'kind': 'reference'},
                    {'root': 'profile', 'path': 'SOUL.md', 'kind': 'soul'},
                    {'root': 'workspace', 'path': 'shared-origin.md', 'kind': 'reference'}]})
        self.spec_path = self.base / 'spec.json'; self.save_spec()
        self.output = self.base / 'conversion'

    def save_spec(self):
        self.spec_path.write_text(json.dumps(self.spec))

    def git(self, repo, *args, input=None):
        env = migration.controlled_env(self.base)
        return subprocess.check_output(['git', '-c', 'core.hooksPath=/dev/null', '-C', str(repo), *args], env=env, input=input, stderr=subprocess.DEVNULL)

    def cli(self, action, ok=True, output=None, node=NODE):
        args = ['python3', str(ROOT / 'ops/hermes-import.py'), action, '--output', str(output or self.output)]
        if action == 'plan': args += ['--spec', str(self.spec_path)]
        else: args += ['--node', node]
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.assertEqual(r.returncode, 0 if ok else 1, r.stderr)
        return json.loads(r.stdout if ok else r.stderr)

    def build(self):
        self.cli('plan'); return self.cli('apply')

    def test_preserves_history_and_source_ownership_without_native_proofs(self):
        planned_sources = {i['id']: {k: migration.inventory(Path(i[k])) for k in ('profile', 'workspace')} for i in self.spec['identities']}
        answer = self.build(); self.assertEqual(answer['evaluationCount'], 60)
        self.assertFalse(answer['nativeHistoryImported']); self.assertFalse(self.hook_marker.exists())
        plan = migration.sealed_read(self.output / 'plan.json')
        common = next(e for e in plan['overlappingSources'] if e['path'] == 'shared-origin.md')
        self.assertEqual({e['identity'] for e in common['owners']}, {'alpha', 'beta'})
        for item in self.spec['identities']:
            identity = item['id']; archive = self.output / 'result/archives' / identity
            report = migration.sealed_read(archive / 'manifest.json')
            self.assertEqual(len(report['gitHistory']), 2)
            self.assertTrue(all(r['reachableCommits'] == 1 for r in report['gitHistory']))
            for repo in report['gitHistory']:
                root = archive / repo['archive']
                self.assertNotIn(self.secret, (root / 'config').read_text())
                self.assertFalse((root / 'hooks').exists())
                for entry in repo['files']:
                    tail = entry['path'][len(repo['path']) + 1:]
                    self.assertEqual(migration.hash_file(root / tail), entry['sha256'])
            self.assertTrue(all(e['archive'] is None for e in report['sources'] if e['path'] in ('.env', 'config.yaml')))
            with sqlite3.connect(archive / 'history.sqlite') as con:
                self.assertEqual(con.execute('select payload from custom_state').fetchone()[0], b'\x00\x01\xff')
                self.assertEqual(con.execute('select active,_compressed_summary from messages').fetchone(), (0, 1))
            data = self.output / 'result/bots' / identity
            for rel in self.git(data, 'ls-files', '-z').decode().split('\0'):
                if rel: self.assertNotIn(self.secret.encode(), (data / rel).read_bytes())
            self.assertFalse((data / 'memory/shared').exists())
            for label in ('profile', 'workspace'):
                self.assertEqual(migration.inventory(Path(item[label])), planned_sources[identity][label])
        cases = migration.sealed_read(self.output / 'result/evaluations/cases.json')['cases']
        self.assertEqual(len({c['source']['sha256'] + ':' + str(c['source']['startLine']) + ':' + c['source']['identity'] for c in cases}), 60)
        self.assertEqual(sum(c['expectation']['decision'] == 'deny' for c in cases), 20)
        self.assertTrue(all(c['sourceVerified'] for c in cases))
        self.cli('verify')

    def test_repeated_apply_is_read_only_and_plan_never_overwrites(self):
        self.build()
        before = migration.inventory(self.output)
        self.assertEqual(self.cli('apply')['status'], 'verified-existing')
        self.assertEqual(self.cli('verify')['status'], 'verified')
        self.assertEqual(migration.inventory(self.output), before)
        self.assertEqual(self.cli('plan', ok=False)['code'], 'OUTPUT_EXISTS')

    def test_source_changed_including_excluded_credentials_refuses(self):
        self.cli('plan')
        p = Path(self.spec['identities'][0]['profile']) / '.env'; p.write_text('API_KEY=changed-fixture\n')
        self.assertEqual(self.cli('apply', ok=False)['code'], 'SOURCE_CHANGED')
        self.assertFalse((self.output / 'result').exists())

    def test_output_changed_refuses_without_repairing_or_overwriting(self):
        self.build()
        p = self.output / 'result/bots/alpha/MEMORY.md'; p.write_text('changed')
        self.assertEqual(self.cli('apply', ok=False)['code'], 'OUTPUT_CHANGED')
        self.assertEqual(p.read_text(), 'changed')

    def test_partial_or_missing_receipt_is_retained(self):
        self.build(); (self.output / 'receipt.json').unlink()
        before = migration.inventory(self.output / 'result')
        self.assertEqual(self.cli('apply', ok=False)['code'], 'INCOMPLETE_OUTPUT_RETAINED_USE_NEW_PLAN')
        self.assertEqual(migration.inventory(self.output / 'result'), before)

    def test_nonprivate_output_is_rejected(self):
        self.build(); p = self.output / 'result/evaluations/cases.json'; p.chmod(0o644)
        self.assertEqual(self.cli('verify', ok=False)['code'], 'PRIVATE_PERMISSION_CHANGED')

    def test_path_traversal_symlinks_and_nested_outputs(self):
        self.spec['identities'][0]['documents'][0]['path'] = '../facts.md'; self.save_spec()
        self.assertEqual(self.cli('plan', ok=False)['code'], 'INVALID_RELATIVE_PATH')
        self.spec['identities'][0]['documents'][0]['path'] = 'facts.md'; self.save_spec()
        source = Path(self.spec['identities'][0]['profile']); (source / 'link').symlink_to('/etc/passwd')
        self.assertEqual(self.cli('plan', ok=False)['code'], 'SOURCE_SYMLINK')
        (source / 'link').unlink()
        nested = Path(self.spec['identities'][0]['workspace']) / 'nested-output'
        self.assertEqual(self.cli('plan', ok=False, output=nested)['code'], 'OUTPUT_SOURCE_OVERLAP')
        repo = self.base / 'unrelated'; repo.mkdir(); self.git(repo, 'init', '-q')
        self.assertEqual(self.cli('plan', ok=False, output=repo / 'private')['code'], 'OUTPUT_INSIDE_GIT')

    def test_missing_document_and_unsupported_git_do_not_copy(self):
        self.spec['identities'][0]['documents'][0]['path'] = 'missing.md'; self.save_spec()
        self.assertEqual(self.cli('plan', ok=False)['code'], 'DOCUMENT_MISSING')
        self.spec['identities'][0]['documents'][0]['path'] = 'facts.md'; self.save_spec()
        p = Path(self.spec['identities'][0]['workspace']) / '.git/objects/info/alternates'; p.write_text('/untrusted/external/objects\n')
        self.assertEqual(self.cli('plan', ok=False)['code'], 'EXTERNAL_GIT_UNSUPPORTED')
        self.assertFalse(self.output.exists())

    def test_count_mismatch_preserves_partial_output_and_no_receipt(self):
        self.spec['identities'][0]['expectedCounts']['messages'] = 2; self.save_spec(); self.cli('plan')
        self.assertEqual(self.cli('apply', ok=False)['code'], 'SQLITE_COUNT_MISMATCH')
        self.assertTrue((self.output / 'result/INCOMPLETE').is_file())
        self.assertFalse((self.output / 'receipt.json').exists())
        self.assertEqual(self.cli('apply', ok=False)['code'], 'INCOMPLETE_OUTPUT_RETAINED_USE_NEW_PLAN')

    def test_node22_rejected_before_conversion(self):
        old = self.base / 'node22'; old.write_text('#!/bin/sh\necho v22.23.2\n'); old.chmod(0o700)
        self.cli('plan')
        self.assertEqual(self.cli('apply', ok=False, node=str(old))['code'], 'NODE_24_9_REQUIRED')
        self.assertFalse((self.output / 'result').exists())

    def test_private_lock_serializes_importers_and_sealed_plan_detects_changes(self):
        self.cli('plan')
        p = self.output / 'import.lock'
        with p.open('w') as f:
            p.chmod(0o600); fcntl.flock(f, fcntl.LOCK_EX)
            self.assertEqual(self.cli('apply', ok=False)['code'], 'IMPORT_BUSY')
        plan = self.output / 'plan.json'; body = json.loads(plan.read_text())
        body['spec']['evaluationCount'] = 61; plan.write_text(json.dumps(body))
        self.assertEqual(self.cli('apply', ok=False)['code'], 'MANIFEST_HASH_MISMATCH')

    def test_shallow_backup_retains_exact_cut_without_fetching_ancestors(self):
        full = self.base / 'full-history'; full.mkdir()
        self.git(full, 'init', '-q'); (full / 'a.md').write_text('before')
        self.git(full, 'add', '.'); self.git(full, 'commit', '-qm', 'older')
        (full / 'a.md').write_text('after'); self.git(full, 'add', '.'); self.git(full, 'commit', '-qm', 'newer')
        nested = Path(self.spec['identities'][0]['workspace']) / 'nested'; shutil.rmtree(nested)
        self.git(self.base, 'clone', '-q', '--depth=1', full.as_uri(), str(nested))
        before = migration.hash_file(nested / '.git/shallow')
        self.build(); self.cli('verify')
        report = migration.sealed_read(self.output / 'result/archives/alpha/manifest.json')
        repo = next(r for r in report['gitHistory'] if r['path'] == 'nested/.git')
        self.assertEqual(repo['historyBoundary'], 'source-shallow')
        self.assertEqual(repo['reachableCommits'], 1)
        self.assertEqual(migration.hash_file(self.output / 'result/archives/alpha' / repo['archive'] / 'shallow'), before)

    def test_nested_json_secrets_and_multiline_pem_are_not_tracked(self):
        profile = Path(self.spec['identities'][0]['profile'])
        nested_secret = 'fixture-nested-json-credential-0123456'
        (profile / 'auth.json').write_text(json.dumps({'accounts': [{'api_key': nested_secret}]}))
        pem = '-----BEGIN PRIVATE KEY-----\nFIXTURE-PRIVATE-KEY-BODY-0123456789\n-----END PRIVATE KEY-----'
        (profile / '.env').write_text('PRIVATE_KEY="' + pem + '"\nAPI_KEY=' + self.secret + '\n')
        (profile / 'SOUL.md').write_text('# Source\n' + nested_secret + '\n' + pem + '\n' + self.secret + '\n')
        self.build(); self.cli('verify')
        data = self.output / 'result/bots/alpha'
        source_lines = (profile / 'SOUL.md').read_text().splitlines()
        wiki_lines = (data / 'wiki/legacy-hermes/doc-001-000.md').read_text().splitlines()
        self.assertEqual(len(wiki_lines) - 6, len(source_lines))
        for rel in self.git(data, 'ls-files', '-z').decode().split('\0'):
            if rel:
                content = (data / rel).read_text()
                for secret in (nested_secret, self.secret, 'FIXTURE-PRIVATE-KEY-BODY-0123456789'):
                    self.assertNotIn(secret, content)

    def test_multiline_redaction_preserves_source_coordinates_at_eof(self):
        for text, secrets in [
            ('heading\nBearer\nfixture-token-0123456', []),
            ('heading\n-----BEGIN PRIVATE KEY-----\nfixture-key-body\n-----END PRIVATE KEY-----', []),
            ('heading\nfixture-multiline\nsecret-value', ['fixture-multiline\nsecret-value'])]:
            result = migration.redact(text, secrets)
            self.assertEqual(len(result.splitlines()), len(text.splitlines()))
            self.assertEqual(result.splitlines()[0], 'heading')
            self.assertNotIn('fixture-', result)

    def test_insufficient_evaluation_or_memory_budget_never_claims_completion(self):
        p = Path(self.spec['identities'][0]['profile']) / 'facts.md'; p.write_text('# Only heading\n')
        self.cli('plan')
        self.assertEqual(self.cli('apply', ok=False)['code'], 'INSUFFICIENT_REAL_EVALUATION_SOURCES')
        self.assertFalse((self.output / 'receipt.json').exists())
        self.spec['identities'][0]['documents'][0]['kind'] = 'role-memory'
        p.write_text('x' * 3600); self.save_spec(); other = self.base / 'large'
        self.cli('plan', output=other)
        self.assertEqual(self.cli('apply', ok=False, output=other)['code'], 'ACTIVE_MEMORY_BUDGET_EXCEEDED')

    def test_wal_snapshot_contains_rows_without_touching_originals(self):
        p = Path(self.spec['identities'][0]['profile']) / 'state.db'
        con = sqlite3.connect(p); self.addCleanup(con.close)
        con.execute('pragma journal_mode=wal'); con.execute('pragma wal_autocheckpoint=0')
        con.execute('insert into messages values (2,?,?,?,?,?)', ('alpha-old-session', 'assistant', 'WAL-only response', 1, 0)); con.commit()
        self.spec['identities'][0]['expectedCounts']['messages'] = 2; self.save_spec()
        before = {suffix: migration.hash_file(Path(str(p) + suffix)) for suffix in ('', '-wal', '-shm')}
        self.build(); self.cli('verify')
        self.assertEqual(before, {suffix: migration.hash_file(Path(str(p) + suffix)) for suffix in ('', '-wal', '-shm')})
        with sqlite3.connect(self.output / 'result/archives/alpha/history.sqlite') as db:
            self.assertEqual(db.execute('select content from messages where id=2').fetchone()[0], 'WAL-only response')

    def assert_no_tracked_credentials(self, data, values):
        for rel in filter(None, self.git(data, 'ls-files', '-z').decode().split('\0')):
            self.assertFalse(migration.excluded(Path(rel)))
            body = (data / rel).read_bytes()
            for value in values: self.assertNotIn(value.encode(), body)
        for line in self.git(data, 'rev-list', '--objects', '--all').splitlines():
            oid = line.split(b' ', 1)[0].decode()
            if self.git(data, 'cat-file', '-t', oid).strip() == b'blob':
                body = self.git(data, 'cat-file', 'blob', oid)
                for value in values: self.assertNotIn(value.encode(), body)

    def test_credential_stores_nested_json_yaml_and_dotenv_are_redacted_before_git(self):
        profile = Path(self.spec['identities'][0]['profile'])
        values = ['opaque-fixture-store-%02d-0123456789' % n for n in range(10)]
        files = {
            'credentials.json': json.dumps({'accounts': [{'api_key': values[0]}, {'value': values[1]}]}),
            'secrets.json': json.dumps({'providers': {'first': {'keys': [values[2]]}}}),
            'auth.yaml': 'accounts:\n  - provider: fixture-provider\n    credentials:\n      accessToken: "' + values[3] + '"\n  - refresh_token: \'' + values[4] + "'\n",
            'api-keys.yml': 'services:\n  fixture-provider:\n    value: ' + values[5] + '\n',
            'keychain.json': json.dumps([{'value': values[6]}]),
            'nested/credentials/config.json': json.dumps({'providers': [{'value': values[7]}]}),
            'config.json': json.dumps({'empty': {}, 'flags': False, 'providers': [{'credentials': {'value': values[8]}}]}),
            '.env.extra': 'export REFRESH_TOKEN="' + values[9] + '" # data only\nEMPTY_CONFIG=\n',
        }
        for rel, body in files.items():
            p = profile / rel; p.parent.mkdir(exist_ok=True, parents=True); p.write_text(body)
        soul = '# Identity\n' + '\n'.join(values) + '\n'
        (profile / 'SOUL.md').write_text(soul)
        originals = {rel: (profile / rel).read_bytes() for rel in files}
        self.build()
        data = self.output / 'result/bots/alpha'
        self.assert_no_tracked_credentials(data, values + [self.secret])
        archive = self.output / 'result/archives/alpha'
        self.assertEqual((archive / 'originals/profile/SOUL.md').read_bytes(), soul.encode())
        report = migration.sealed_read(archive / 'manifest.json')
        for rel, body in originals.items():
            self.assertEqual((profile / rel).read_bytes(), body)
            entry = next(e for e in report['sources'] if e['root'] == 'profile' and e['path'] == rel)
            self.assertIsNone(entry['archive']); self.assertEqual(entry['sha256'], hashlib.sha256(body).hexdigest())
        before = migration.inventory(self.output)
        for _ in range(2): self.assertEqual(self.cli('verify')['status'], 'verified')
        self.assertEqual(before, migration.inventory(self.output))
        self.assert_no_tracked_credentials(data, values + [self.secret])

    def test_named_credential_source_inside_git_metadata_is_not_silently_skipped(self):
        item = self.spec['identities'][0]
        value = 'opaque-fixture-git-metadata-credential-0123456789'
        credential = Path(item['workspace']) / '.git/credentials.json'
        credential.write_text(json.dumps({'api_key': value}))
        (Path(item['profile']) / 'SOUL.md').write_text('# Identity\n' + value + '\n')
        self.build(); self.cli('verify')
        self.assert_no_tracked_credentials(self.output / 'result/bots/alpha', [value])
        report = migration.sealed_read(self.output / 'result/archives/alpha/manifest.json')
        entry = next(e for e in report['sources'] if e['root'] == 'workspace' and e['path'] == '.git/credentials.json')
        self.assertIsNone(entry['archive'])
        self.assertEqual(migration.hash_file(credential), entry['sha256'])

    def test_empty_configuration_and_literal_dotenv_do_not_execute(self):
        samples = [('config.yaml', '{}\n'), ('config.json', '{"providers":{},"api_key":"","enabled":false,"max_tokens":1024}'),
                   ('credentials.json', '{}'), ('secrets.yml', 'null\n')]
        for name, text in samples:
            with self.subTest(name=name):
                p = self.base / name; p.write_text(text)
                entry = {'path': name, 'bytes': p.stat().st_size, 'sha256': migration.hash_file(p)}
                secrets, report = migration.scan_credential_sources({'profile': str(self.base)}, {'profile': [entry]})
                self.assertEqual(secrets, []); self.assertEqual(report['errors'], {})
        marker = self.base / 'never-executed'
        text = 'API_KEY="$(touch ' + str(marker) + ')"\nTOKEN=literal-fixture-token\n'
        result = migration.credential_dotenv(text)
        self.assertEqual(result['API_KEY'], '$(touch ' + str(marker) + ')')
        self.assertFalse(marker.exists())

    def test_unknown_binary_large_malformed_or_ambiguous_credential_source_refuses_plan(self):
        profile = Path(self.spec['identities'][0]['profile'])
        samples = [
            ('credentials.toml', b'api_key="fixture-opaque"\n', 'CREDENTIAL_SOURCE_UNSUPPORTED_FORMAT'),
            ('credentials.json', b'\x00\xffbinary', 'CREDENTIAL_SOURCE_NON_TEXT'),
            ('secrets.json', b'x' * (4 * 1024 * 1024 + 1), 'CREDENTIAL_SOURCE_TOO_LARGE'),
            ('credentials.json', b'{bad-json}', 'CREDENTIAL_SOURCE_INVALID_JSON'),
            ('credentials.json', b'{"api_key":"first-fixture","api_key":"second-fixture"}', 'CREDENTIAL_SOURCE_DUPLICATE_KEY'),
            ('config.yaml', b'api_key: [broken-flow,\n', 'CREDENTIAL_SOURCE_INVALID_JSON'),
            ('secrets.yaml', b'value: !!python/object/apply:os.system [echo]\n', 'CREDENTIAL_SOURCE_UNSUPPORTED_YAML'),
            ('secrets.yaml', b'value: &anchor fixture-value\nother: *anchor\n', 'CREDENTIAL_SOURCE_UNSUPPORTED_YAML'),
            ('credentials.json', b'{"api_key":12345678}', 'CREDENTIAL_VALUE_UNSUPPORTED'),
            ('credentials.json', b'{"api_key":"abc"}', 'CREDENTIAL_TOO_SHORT_FOR_SAFE_IMPORT'),
            ('.env.extra', b'API_KEY="unterminated\n', 'CREDENTIAL_SOURCE_INVALID_DOTENV'),
            ('.env.extra', b'API_KEY=first-fixture\nAPI_KEY=second-fixture\n', 'CREDENTIAL_SOURCE_DUPLICATE_KEY'),
            ('private-key.pem', b'not-a-complete-private-key', 'CREDENTIAL_SOURCE_INVALID_PEM'),
        ]
        for name, body, code in samples:
            with self.subTest(name=name, code=code):
                p = profile / name; p.write_bytes(body)
                self.assertEqual(self.cli('plan', ok=False)['code'], code)
                self.assertFalse(self.output.exists())
                p.unlink()

    def test_yaml_blocks_plural_keys_and_json_escapes_collect_effective_values(self):
        text = 'providers:\n  - credentials:\n      values:\n        - fixture-first-token\n        - fixture-second-token\n    api_keys: {"primary":"fixture-flow-token"}\n  - private_key: |-\n      -----BEGIN PRIVATE KEY-----\n      fixture-multiline-key-body\n      -----END PRIVATE KEY-----\n'
        parsed = migration.credential_yaml(text)
        self.assertEqual(parsed['providers'][0]['credentials']['values'], ['fixture-first-token', 'fixture-second-token'])
        self.assertIn('fixture-multiline-key-body', parsed['providers'][1]['private_key'])
        p = self.base / 'config.yaml'; p.write_text(text)
        entry = {'path': p.name, 'bytes': p.stat().st_size, 'sha256': migration.hash_file(p)}
        values, report = migration.scan_credential_sources({'profile': str(self.base)}, {'profile': [entry]})
        self.assertFalse(report['errors'])
        for value in ['fixture-first-token', 'fixture-second-token', 'fixture-flow-token']:
            self.assertIn(value, values)
        quoted = migration.credential_json('{"credentials":{"value":"fixture-\\u0074oken"}}')
        self.assertEqual(quoted['credentials']['value'], 'fixture-token')

    def test_pem_source_and_bare_encoded_key_body_are_not_tracked(self):
        import base64
        profile = Path(self.spec['identities'][0]['profile'])
        body = base64.b64encode(b'disposable-fixture-key-material-0123456789').decode()
        pem = '-----BEGIN PRIVATE KEY-----\n' + body + '\n-----END PRIVATE KEY-----\n'
        (profile / 'private-key.pem').write_text(pem)
        (profile / 'SOUL.md').write_text('# Identity\n' + pem + 'A previous opaque value: ' + body + '\n')
        self.build(); self.cli('verify')
        self.assert_no_tracked_credentials(self.output / 'result/bots/alpha', [body])
        self.assertEqual((profile / 'private-key.pem').read_text(), pem)

    def test_actual_worktree_and_history_only_git_blob_checks_refuse_leaks(self):
        self.build()
        data = self.output / 'result/bots/alpha'; control = self.output / 'result/control'
        leak = data / 'temporary-leak.md'; leak.write_text(self.secret)
        self.git(data, 'add', '--', leak.name); self.git(data, 'commit', '-qm', 'fixture: injected credential')
        with self.assertRaisesRegex(migration.Refused, '^CREDENTIAL_IN_IMPORTED_WORKTREE$'):
            migration.verify_workspace_credentials(data, [self.secret], control)
        self.git(data, 'rm', '-q', '--', leak.name); self.git(data, 'commit', '-qm', 'fixture: removed current credential')
        before = migration.inventory(data)
        with self.assertRaisesRegex(migration.Refused, '^CREDENTIAL_IN_IMPORTED_GIT_BLOB$'):
            migration.verify_workspace_credentials(data, [self.secret], control)
        self.assertEqual(before, migration.inventory(data))

    def test_leaking_payload_refuses_before_node_or_initialization_commit(self):
        from unittest.mock import patch
        self.cli('plan')
        with patch.object(migration, 'workspace_payload', return_value={'files': {'MEMORY.md': self.secret}}), \
                patch.object(migration, 'node_workspace') as node:
            with self.assertRaisesRegex(migration.Refused, '^CREDENTIAL_IN_IMPORTED_DOCUMENT$'):
                migration.apply(self.output, NODE)
            node.assert_not_called()
        self.assertFalse((self.output / 'result/bots/alpha/.git').exists())
        self.assertFalse((self.output / 'receipt.json').exists())
        self.assertTrue((self.output / 'result/INCOMPLETE').exists())

    def test_template_collision_also_refuses_before_initialization_commit(self):
        from unittest.mock import patch
        self.cli('plan')
        # A credential can collide with fixed template content. Replacing its
        # source occurrences alone must not let the initialization Git retain it.
        template_text = (ROOT / 'templates/workspace/AGENTS.md').read_text()
        collision = next(line for line in template_text.splitlines() if len(line) >= 4)
        with patch.object(migration, 'env_secrets', return_value=[collision]), \
                patch.object(migration, 'node_workspace') as node:
            with self.assertRaisesRegex(migration.Refused, '^CREDENTIAL_IN_IMPORTED_DOCUMENT$'):
                migration.apply(self.output, NODE)
            node.assert_not_called()
        self.assertFalse((self.output / 'result/bots/alpha/.git').exists())



if __name__ == '__main__':
    unittest.main(verbosity=2)
