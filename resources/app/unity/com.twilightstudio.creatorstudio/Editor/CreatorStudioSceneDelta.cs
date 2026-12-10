#if UNITY_EDITOR
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using UnityEditor;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace TwilightStudio.CreatorStudio
{
    /// <summary>
    /// Scene deltas: what moved, so a collaboration member can follow the scene
    /// without waiting for the whole asset pass that the file sync triggers.
    ///
    /// The bridge stays a server — the app already polls it for state, so it polls
    /// this too, and nothing in the editor needs to know the app's port or make
    /// outgoing requests.
    ///
    /// The check is a cheap transform comparison at a fixed interval, capped in
    /// size so a huge scene cannot stall the editor. Only objects whose transform
    /// or active state actually changed are reported, and each reports the fields
    /// that changed so a member never loses the ones it already had.
    /// </summary>
    [InitializeOnLoad]
    public static class CreatorStudioSceneDelta
    {
        const double IntervalSeconds = 0.5;
        const int MaxObjects = 4000;
        const int MaxEntries = 400;

        [Serializable]
        public class Entry
        {
            public string path;
            public float[] position;
            public float[] rotation;
            public float[] scale;
            public bool active;
            public bool hasActive;
            public int version;
        }

        [Serializable]
        public class Payload
        {
            public bool ok = true;
            public int version;
            public string sceneName;
            public Entry[] objects;
        }

        struct Snapshot
        {
            public Vector3 position;
            public Quaternion rotation;
            public Vector3 scale;
            public bool active;
        }

        static readonly Dictionary<string, Snapshot> known = new Dictionary<string, Snapshot>();
        static readonly List<Entry> entries = new List<Entry>();
        static int version;
        static double nextTick;

        static CreatorStudioSceneDelta()
        {
            EditorApplication.update += Tick;
        }

        static void Tick()
        {
            if (EditorApplication.isPlayingOrWillChangePlaymode) return;
            if (EditorApplication.timeSinceStartup < nextTick) return;
            nextTick = EditorApplication.timeSinceStartup + IntervalSeconds;
            try
            {
                Scan();
            }
            catch (Exception error)
            {
                Debug.LogWarning("[Creator Studio] Scene delta scan failed: " + error.Message);
            }
        }

        static string PathOf(Transform transform)
        {
            var builder = new StringBuilder("/" + transform.name);
            var current = transform.parent;
            var guard = 0;
            while (current != null && guard++ < 64)
            {
                builder.Insert(0, "/" + current.name);
                current = current.parent;
            }
            return builder.ToString();
        }

        static bool Changed(Snapshot before, Snapshot after)
        {
            return (before.position - after.position).sqrMagnitude > 1e-8f
                || Quaternion.Angle(before.rotation, after.rotation) > 0.01f
                || (before.scale - after.scale).sqrMagnitude > 1e-8f
                || before.active != after.active;
        }

        static void Scan()
        {
            var scene = SceneManager.GetActiveScene();
            if (!scene.IsValid()) return;

            var seen = new HashSet<string>();
            var roots = scene.GetRootGameObjects();
            var budget = MaxObjects;

            void Visit(Transform transform)
            {
                if (budget-- <= 0 || transform == null) return;
                var path = PathOf(transform);
                seen.Add(path);
                var snapshot = new Snapshot
                {
                    position = transform.position,
                    rotation = transform.rotation,
                    scale = transform.lossyScale,
                    active = transform.gameObject.activeSelf,
                };

                if (known.TryGetValue(path, out var before) && Changed(before, snapshot))
                {
                    var entry = new Entry
                    {
                        path = path,
                        version = ++version,
                        active = snapshot.active,
                        hasActive = before.active != snapshot.active,
                    };
                    // Only the fields that moved travel: a member that already has
                    // the rotation must not receive a stale one alongside a new
                    // position.
                    if ((before.position - snapshot.position).sqrMagnitude > 1e-8f)
                        entry.position = new[] { snapshot.position.x, snapshot.position.y, snapshot.position.z };
                    if (Quaternion.Angle(before.rotation, snapshot.rotation) > 0.01f)
                        entry.rotation = new[] { snapshot.rotation.eulerAngles.x, snapshot.rotation.eulerAngles.y, snapshot.rotation.eulerAngles.z };
                    if ((before.scale - snapshot.scale).sqrMagnitude > 1e-8f)
                        entry.scale = new[] { snapshot.scale.x, snapshot.scale.y, snapshot.scale.z };
                    Record(entry);
                }
                else if (!known.ContainsKey(path))
                {
                    // First sighting: report it so a member can create the object.
                    Record(new Entry
                    {
                        path = path,
                        version = ++version,
                        position = new[] { snapshot.position.x, snapshot.position.y, snapshot.position.z },
                        rotation = new[] { snapshot.rotation.eulerAngles.x, snapshot.rotation.eulerAngles.y, snapshot.rotation.eulerAngles.z },
                        scale = new[] { snapshot.scale.x, snapshot.scale.y, snapshot.scale.z },
                        active = snapshot.active,
                        hasActive = true,
                    });
                }

                known[path] = snapshot;
                for (var index = 0; index < transform.childCount; index += 1)
                {
                    Visit(transform.GetChild(index));
                }
            }

            foreach (var root in roots)
            {
                if (root != null) Visit(root.transform);
            }

            // Forget objects that were deleted or renamed, so their old path does
            // not linger in the table forever.
            if (known.Count > seen.Count)
            {
                var stale = new List<string>();
                foreach (var path in known.Keys)
                {
                    if (!seen.Contains(path)) stale.Add(path);
                }
                foreach (var path in stale) known.Remove(path);
            }
        }

        static void Record(Entry entry)
        {
            entries.Add(entry);
            if (entries.Count > MaxEntries)
            {
                entries.RemoveRange(0, entries.Count - MaxEntries);
            }
        }

        /// <summary>GET /scene-delta?since=N — entries newer than the caller's version.</summary>
        public static string BuildPayloadJson(string sinceRaw)
        {
            int since;
            if (!int.TryParse(sinceRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out since)) since = 0;
            var fresh = new List<Entry>();
            foreach (var entry in entries)
            {
                if (entry.version > since) fresh.Add(entry);
            }
            var payload = new Payload
            {
                version = version,
                sceneName = SceneManager.GetActiveScene().name,
                objects = fresh.ToArray(),
            };
            return JsonUtility.ToJson(payload);
        }

        /// <summary>Test hook: forget the table so the next scan reports everything.</summary>
        public static void Reset()
        {
            known.Clear();
            entries.Clear();
            version = 0;
        }
    }
}
#endif
