import unittest
from unittest.mock import patch, MagicMock
import verify_installers

class TestVerifyInstallers(unittest.TestCase):
    def test_transient_failure_classification(self):
        self.assertTrue(verify_installers.is_transient_failure("API rate limit exceeded for 128.203.197.218"))
        self.assertTrue(verify_installers.is_transient_failure("Connection reset by peer"))
        self.assertTrue(verify_installers.is_transient_failure("HTTP/2 503"))
        self.assertTrue(verify_installers.is_transient_failure("502 Bad Gateway"))
        self.assertFalse(verify_installers.is_transient_failure("command not found"))
        self.assertFalse(verify_installers.is_transient_failure("error: package missing"))

    @patch('verify_installers.subprocess.Popen')
    @patch('verify_installers.time.sleep')
    def test_retry_loop_transient(self, mock_sleep, mock_popen):
        process_fail = MagicMock()
        process_fail.stdout = ["API rate limit exceeded\n"]
        process_fail.returncode = 1
        process_fail.wait.return_value = 1
        
        process_success = MagicMock()
        process_success.stdout = ["Success\n"]
        process_success.returncode = 0
        process_success.wait.return_value = 0
        
        mock_popen.side_effect = [process_fail, process_fail, process_success]
        
        class DummyMethod:
            target = "dummy"
            
        verify_installers.UNATTENDED = {}
        
        rc = verify_installers.run(DummyMethod(), "dummy_cmd")
        self.assertEqual(rc, 0)
        self.assertEqual(mock_popen.call_count, 3)
        self.assertEqual(mock_sleep.call_count, 2)

    @patch('verify_installers.subprocess.Popen')
    @patch('verify_installers.time.sleep')
    def test_retry_loop_generic_failure(self, mock_sleep, mock_popen):
        process_fail = MagicMock()
        process_fail.stdout = ["error: package missing\n"]
        process_fail.returncode = 1
        process_fail.wait.return_value = 1
        
        mock_popen.return_value = process_fail
        
        class DummyMethod:
            target = "dummy"
            
        verify_installers.UNATTENDED = {}
        
        rc = verify_installers.run(DummyMethod(), "dummy_cmd")
        self.assertEqual(rc, 1)
        self.assertEqual(mock_popen.call_count, 1)
        self.assertEqual(mock_sleep.call_count, 0)

if __name__ == '__main__':
    unittest.main()
