"""Exercise AC device event import and history without live services."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch


class DeviceEventLogsTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix='ecotrack-events-')
        self.addCleanup(work.cleanup)
        env = patch.dict(os.environ, {'ECOTRACK_SQLITE_DB_PATH': str(Path(work.name) / 'telemetry.db'),
            'SUPABASE_URL': 'https://cloud.test', 'SUPABASE_SERVICE_ROLE_KEY': 'fixture-service-key'})
        env.start()
        self.addCleanup(env.stop)
        spec = importlib.util.spec_from_file_location('event_test_backend', Path(__file__).resolve().parents[1] / 'backend/app.py')
        self.backend = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.backend)
        self.api = self.backend.app.test_client()
        self.api.environ_base['HTTP_AUTHORIZATION'] = 'Bearer ' + self.backend.monitoring_service.admin_token
        self.monitor = 'b993a45c-ecf8-445c-9cf9-b17810bf2d21'
        self.backend.monitoring_service.reconcile_registry({'devices': [{
            'id': self.monitor, 'registry_node_id': 'registered-node', 'device': {
                'name': 'Controller fixture', 'aircon_id': 'ac-fixture', 'aircon_name': 'Fixture AC',
                'aircon_type': 'Split Inverter', 'location': 'Building · Floor · Room', 'expected_interval_seconds': 5}}]})
        self.backend.monitoring_service.bridge_cloud([{'id': 'sensor-reading', 'node_id': 'registered-node',
            'observed_at': '2026-10-02T16:00:02Z', 'interval_seconds': 5, 'temperature': 29}])

    def event(self, identifier='event-1', **values):
        return {'id': identifier, 'node_id': 'registered-node', 'device_id': 'esp32s3-001122334455',
            'aircon_id': 'ac-fixture', 'observed_at': '2026-10-02T16:00:03Z', 'event_type': 'IR_TX',
            'detail': {'status': 'transmitted', 'state': {'power': False, 'mode': 'cool', 'temp': 26}}, **values}

    def history(self, source='device-events', **params):
        return self.api.get('/api/monitoring/' + source, query_string={
            'from': '2026-10-03T00:00:00+08:00', 'to': '2026-10-04T00:00:00+08:00',
            'node_id': self.monitor, **params}).get_json()

    def test_history_keeps_frozen_pages_and_separates_sensor_samples(self):
        service = self.backend.monitoring_service
        service.archive_device_events([self.event(),
            self.event('rx-in-window', aircon_id=None, event_type='IR_RX', observed_at='2026-10-02T16:00:01Z',
                       detail={'status': 'decoded', 'state': {'mode': 'heat'}}),
            self.event('raw-in-window', aircon_id=None, event_type='IR_RX', observed_at='2026-10-02T16:00:04Z',
                       detail={'status': 'undecoded'}),
            self.event('failed-in-window', observed_at='2026-10-02T16:00:04Z',
                       detail={'status': 'failed', 'state': {'mode': 'dry'}}),
            self.event('power-only', observed_at='2026-10-02T16:00:04Z',
                       detail={'status': 'transmitted', 'state': {'power': True}}),
            self.event('rx-before-midnight', aircon_id=None, event_type='IR_RX',
                       observed_at='2026-10-02T15:59:59Z', detail={'status': 'decoded', 'state': {'mode': 'auto'}})])
        first = self.history(per_page='1', start_time='00:00', end_time='00:00')
        self.assertEqual(first['total'], 2)
        event = first['items'][0]
        self.assertEqual(event['id'], 'event-1')
        self.assertEqual(event['node_id'], self.monitor)
        self.assertEqual(event['control_snapshot']['configured_state'], {'mode': 'cool', 'temp': 26, 'fan': None})
        self.assertNotIn('detail', event)
        self.assertIsNone(event['ac_on'])
        service.archive_device_events([self.event('new', observed_at='2026-10-02T16:00:05Z')])
        second = self.history(per_page='1', page='2', snapshot=first['snapshot'])
        self.assertEqual(second['total'], 2)
        self.assertEqual(second['items'][0]['id'], 'rx-in-window')
        self.assertIsNone(second['items'][0]['aircon_id'])
        self.assertEqual(self.history(source='telemetry')['total'], 1)
        self.assertEqual(self.history()['total'], 3)
        self.assertEqual(self.history(node_id='registered-node')['total'], 3)
        self.assertEqual(self.history(node_id='different-node')['total'], 0)
        self.assertEqual(self.history(aircon_id='ac-fixture')['total'], 2)
        self.assertEqual(self.history(start_time='00:01', end_time='00:02')['total'], 0)

    def test_periodic_device_updates_log_their_own_control_settings(self):
        service = self.backend.monitoring_service
        service.archive_device_events([self.event()])
        first = self.history(per_page='1')

        def reading(seconds, mode):
            return {'id': f'device-reading-{seconds}', 'node_id': 'registered-node',
                    'observed_at': f'2026-10-02T16:00:{seconds:02d}Z', 'interval_seconds': 5,
                    'rssi': -69, 'status': 'online',
                    'control_snapshot': {'configured_state': {'mode': mode, 'temp': 26, 'fan': 'low'}}}

        self.assertEqual(service.bridge_cloud([reading(5, 'cool'), reading(10, 'cool')]), 2)
        result = self.history(per_page='2', node_id='registered-node')
        self.assertEqual(result['total'], 3)
        self.assertEqual([item['observed_at'] for item in result['items']],
                         ['2026-10-02T16:00:10.000Z', '2026-10-02T16:00:05.000Z'])
        self.assertEqual([item['rssi_dbm'] for item in result['items']], [-69, -69])
        self.assertEqual([item['target_temperature_c'] for item in result['items']], [26, 26])
        self.assertTrue(all(item['ac_on'] is None for item in result['items']))
        self.assertEqual(self.history(snapshot=first['snapshot'])['total'], 1)
        self.assertEqual(self.history(snapshot=result['snapshot'], per_page='2', page='2')['items'][0]['id'], 'event-1')

    def test_events_preserve_their_recorded_network_fields(self):
        service = self.backend.monitoring_service
        detail = {'status': 'transmitted', 'state': {'mode': 'cool'}, 'rssi_dbm': -72,
                  'connection_status': 'online', 'connection_observed_at': '2026-10-02T16:00:03Z'}
        service.archive_device_events([self.event(detail=detail)])
        event = self.history()['items'][0]
        self.assertEqual(event['rssi_dbm'], -72)
        self.assertEqual(event['connection_status'], 'online')
        self.assertEqual(event['connection_observed_at'], '2026-10-02T16:00:03.000Z')
        self.assertIsNone(event['ac_on'])

    def test_old_acknowledgements_prove_connectivity_but_never_supply_missing_rssi(self):
        service = self.backend.monitoring_service
        service.archive_device_events([self.event(), self.event('rx-old', event_type='IR_RX',
            detail={'status': 'decoded', 'state': {'mode': 'cool'}})])
        events = {row['id']: row for row in self.history()['items']}
        self.assertIsNone(events['event-1']['rssi_dbm'])
        self.assertEqual(events['event-1']['connection_status'], 'online')
        self.assertEqual(events['event-1']['connection_observed_at'], events['event-1']['observed_at'])
        self.assertIsNone(events['rx-old']['rssi_dbm'])
        self.assertIsNone(events['rx-old']['connection_status'])

    def test_invalid_recorded_network_fields_do_not_become_signal_measurements(self):
        service = self.backend.monitoring_service
        for index, value in enumerate([True, '-72', -128, 1, None]):
            service.archive_device_events([self.event('invalid-' + str(index), event_type='IR_RX',
                detail={'status': 'decoded', 'state': {'mode': 'cool'}, 'rssi_dbm': value,
                        'connection_status': 'connected', 'connection_observed_at': 'invalid'})])
        for event in self.history()['items']:
            self.assertIsNone(event['rssi_dbm'])
            self.assertIsNone(event['connection_status'])
            self.assertIsNone(event['connection_observed_at'])
        service.archive_device_events([self.event('offline-recorded', event_type='IR_RX',
            detail={'status': 'decoded', 'state': {'mode': 'cool'}, 'rssi_dbm': 0,
                    'connection_status': 'offline'})])
        event = next(row for row in self.history()['items'] if row['id'] == 'offline-recorded')
        self.assertEqual(event['rssi_dbm'], 0)
        self.assertEqual(event['connection_status'], 'offline')

    def test_acknowledges_only_committed_exact_ids_and_retries_idempotently(self):
        first = self.event()
        broken = self.event('broken', observed_at=None)
        response = Mock()
        response.json.return_value = [first, broken]
        accepted = Mock()

        def delete(url, **kwargs):
            self.assertEqual(kwargs['params'], {'id': 'in.("event-1")'})
            self.assertEqual(self.history()['total'], 1)
            return accepted

        with patch.object(self.backend.requests, 'get', return_value=response), \
                patch.object(self.backend.requests, 'delete', side_effect=delete) as acknowledge:
            accepted.raise_for_status.side_effect = self.backend.requests.ReadTimeout('fixture')
            with self.assertRaises(self.backend.requests.ReadTimeout):
                self.backend.sync_cloud_device_events_once()
            accepted.raise_for_status.side_effect = None
            with self.assertRaisesRegex(ValueError, 'were retained'):
                self.backend.sync_cloud_device_events_once()
            self.assertEqual(acknowledge.call_count, 2)
        self.assertEqual(self.history()['total'], 1)


if __name__ == '__main__':
    unittest.main()
