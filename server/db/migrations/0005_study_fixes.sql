-- Study fixes.
--
-- XP for a quiz attempt, a daily login, a completed set of daily quests and the
-- like is granted through award_xp(), which already rewards a given
-- (user, source type, source id) once; the server now always passes a source id
-- it built itself (the attempt id, the date, ...). Nothing new is needed for
-- that. Quiz attempts are recognised by the primary key the device chose.

-- A client-reported study activity (POST /api/stats/track-activity) carries an
-- id chosen by the client; a repeated report is found through this index.
CREATE INDEX IF NOT EXISTS user_study_sessions_activity_id_idx
  ON user_study_sessions (user_id, session_type, (metadata ->> 'activityId'))
  WHERE metadata ->> 'activityId' IS NOT NULL;
