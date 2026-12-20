import os, tempfile, unittest, sys, json
from pathlib import Path
from unittest.mock import MagicMock, patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import server
TRIP={"id":"test-1","date":"2026-12-20","time":"08:00","origin":"Pune","destination":"Mumbai","vehicle":"Car","roadType":"Highway","distance":150,"duration":180,"breakMinutes":15,"continuousMinutes":90,"fuel":10,"fuelCost":1000}
class Tests(unittest.TestCase):
    def test_validation(self):
        self.assertEqual(server.validate_trips([TRIP])[0]["distance"],150)
        for invalid in (dict(TRIP,distance=-2),dict(TRIP,date="2026-02-30"),dict(TRIP,continuousMinutes=181)):
            with self.assertRaises(server.Invalid):server.validate_trips([invalid])
        with self.assertRaises(server.Invalid):server.validate_trips([TRIP,TRIP])
    def test_sqlite_and_revision(self):
        with tempfile.TemporaryDirectory() as folder,patch.dict(os.environ,{"DRIVING_DB":str(Path(folder)/"test.sqlite")}):
            self.assertEqual(server.read_local()["revision"],0)
            self.assertEqual(server.write_local(0,server.validate_trips([TRIP]))["revision"],1)
            self.assertIsNone(server.write_local(0,[]))
            self.assertEqual(server.read_local()["trips"][0]["origin"],"Pune")
    def test_databricks_mock(self):
        conn=MagicMock()
        cur=conn.__enter__.return_value.cursor.return_value.__enter__.return_value
        with patch.dict(os.environ,{"DATABRICKS_BACKUP_TABLE":"main.my_driving.trip_backups"}),patch.object(server,"connect_databricks",return_value=conn):
            result=server.backup_databricks(server.validate_trips([TRIP]))
            self.assertEqual(result["count"],1)
            sql,params=cur.execute.call_args.args
            self.assertIn("VALUES (?, ?, ?, ?)",sql)
            self.assertEqual(json.loads(params[3])["trips"][0]["origin"],"Pune")
            cur.fetchone.return_value=(result["backup_id"],result["created_at"],params[3])
            self.assertEqual(server.restore_databricks()["trips"][0]["origin"],"Pune")
        with patch.dict(os.environ,{"DATABRICKS_BACKUP_TABLE":"main.my_driving.x;DROP"}):
            with self.assertRaises(server.Invalid):server.databricks_table()
if __name__=="__main__":unittest.main()
