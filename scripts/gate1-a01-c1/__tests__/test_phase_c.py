"""Offline launcher tests. All processes, network checks and Windows job calls are simulated."""
import importlib.util
import io
import os
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

SPEC = importlib.util.spec_from_file_location('phase_c', Path(__file__).parents[1] / 'phase_c.py')
runner = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(runner)


class QualificationTests(unittest.TestCase):
    # Replace the entire environment so tests cannot pass through an operator's settings.
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {
            'OS': 'Windows_NT', 'PROCESSOR_ARCHITECTURE': 'AMD64', 'NUMBER_OF_PROCESSORS': '4',
            'NODE_OPTIONS': 'ignored', 'NODE_PATH': 'ignored', 'HTTPS_PROXY': 'ignored',
            'UNRELATED_INPUT': 'ignored',
        }, clear=True))
        self.enterContext(patch.object(runner, 'REPORT', {'attempts': 0}))
        self.env = runner.environment()

    # Verify the child is independent of launcher state and receives fresh synthetic inputs.
    def test_environment(self):
        for key in ('NODE_OPTIONS', 'NODE_PATH', 'HTTPS_PROXY', 'UNRELATED_INPUT'):
            self.assertNotIn(key, self.env)
        first = runner.markers(self.env)
        self.assertTrue(first[0].endswith(b'.invalid'))
        self.assertGreaterEqual(len(first[3]), 32)
        self.assertFalse(set(first).intersection(runner.markers(runner.environment())))

    # A server-only literal can straddle two reads or appear in either subprocess stream.
    def test_split_marker_and_private_output(self):
        values = runner.markers(self.env)
        payload = b'x' * (1024**2 - 3) + b'.'.join(values) + values[1]
        self.assertEqual(runner.inspect_bytes(io.BytesIO(payload), values), (len(payload), [1, 2, 1, 1]))
        for streams in ([values[2], b''], [b'', values[3]]):
            result = {}
            with self.assertRaisesRegex(runner.Stop, 'server_marker_output'):
                runner.classify('fixture', streams, self.env, result)
            self.assertEqual(set(result), {'markers', 'bytes'})

    # An attempted SWC download or package repair cannot be accepted as an offline build.
    def test_installation_indicators(self):
        for line in (b'Downloading swc package', b'Installing dependencies', b'patching...'):
            with self.assertRaisesRegex(runner.Stop, 'unexpected_activity'):
                runner.classify('fixture', [line, b''], self.env, {})

    # Verify that a connected adapter, missing loopback or diagnostic output stops execution.
    def test_adapter_status(self):
        with patch.object(runner.sp, 'run') as run:
            for code, stderr in ((2, b''), (3, b''), (0, b'warning')):
                run.return_value = Mock(returncode=code, stderr=stderr)
                with self.assertRaisesRegex(runner.Stop, 'external_connectivity_uncertain'):
                    runner.offline(self.env)
            run.return_value = Mock(returncode=0, stderr=b'')
            runner.offline(self.env)
        self.assertEqual(runner.REPORT['offlineSnapshots'], 1)

    # Ensure an existing receipt prevents any confirmation prompt, process or cleanup.
    def test_no_replay(self):
        with patch.object(runner.sys, 'stdin') as stdin, patch.object(runner.os.path, 'lexists', return_value=True), \
                patch('builtins.input') as prompt, patch.object(runner, 'node_step') as launch:
            stdin.isatty.return_value = True
            with self.assertRaisesRegex(runner.Stop, 'console_or_existing_receipt'):
                runner.c1()
            prompt.assert_not_called()
            launch.assert_not_called()

    # Simulate a relay with private streams. Never create an OS process or allocate a Windows job.
    def mock_job(self):
        api = Mock()
        self.enterContext(patch.object(runner, 'kernel', return_value=api))
        self.enterContext(patch.object(runner, 'set_limits'))
        self.enterContext(patch.object(runner, 'active', return_value=0))
        self.enterContext(patch.object(runner.sp, 'CREATE_NO_WINDOW', 0, create=True))
        launch = self.enterContext(patch.object(runner.sp, 'Popen'))
        relay = launch.return_value
        relay.stdin = Mock()
        relay.stdout = io.BytesIO(b'')
        relay.stderr = io.BytesIO(b'')
        relay._handle = 1
        relay.poll.return_value = relay.returncode = 0
        return api, relay

    # Simulate an unsuccessful limit readback and ensure even the blocked relay is never started.
    def test_unconfirmed_limits(self):
        api, _ = self.mock_job()
        runner.set_limits.side_effect = runner.Stop('job_readback')
        with self.assertRaisesRegex(runner.Stop, 'job_readback'):
            runner.node_step('fixture', [], self.env)
        runner.sp.Popen.assert_not_called()
        api.CloseHandle.assert_called_once()

    # The gate byte must never be written if job assignment failed.
    def test_assignment_failure(self):
        api, relay = self.mock_job()
        api.AssignProcessToJobObject.return_value = False
        with self.assertRaisesRegex(runner.Stop, 'job_assignment'):
            runner.node_step('fixture', [], self.env)
        relay.stdin.write.assert_not_called()
        relay.kill.assert_called_once()
        api.CloseHandle.assert_called_once()

    # A failed command is recorded once, with no retry and no raw child output.
    def test_child_failure(self):
        api, relay = self.mock_job()
        runner.active.side_effect = [1, 0, 0, 0]
        relay.poll.return_value = relay.returncode = 1
        with self.assertRaisesRegex(runner.Stop, 'fixture_failed'):
            runner.node_step('fixture', [], self.env)
        runner.sp.Popen.assert_called_once()
        relay.stdin.write.assert_called_once_with(b'1')
        self.assertTrue(runner.REPORT['steps']['fixture']['empty'])
        api.CloseHandle.assert_called_once()

    # Check that cancellation while a descendant is active invokes job-wide termination.
    def test_interruption(self):
        api, relay = self.mock_job()
        runner.active.side_effect = [1, 1, 0, 0]
        relay.poll.side_effect = KeyboardInterrupt()
        with self.assertRaises(KeyboardInterrupt):
            runner.node_step('fixture', [], self.env)
        api.TerminateJobObject.assert_called_once()
        api.CloseHandle.assert_called_once()
        self.assertTrue(runner.REPORT['steps']['fixture']['empty'])


if __name__ == '__main__':
    unittest.main()
