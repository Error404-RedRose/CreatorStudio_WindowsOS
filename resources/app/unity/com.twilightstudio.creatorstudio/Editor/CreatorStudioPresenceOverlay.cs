#if UNITY_EDITOR
using UnityEditor;
using UnityEngine;

namespace TwilightStudio.CreatorStudio
{
    /// <summary>
    /// Draws the Creator Studio presence orbs in the Game view while the synced
    /// project is playing, so members see each other's names above their heads.
    /// The bridge spawns this component on demand and hides it from the scene.
    /// </summary>
    [ExecuteInEditMode]
    public class CreatorStudioPresenceOverlay : MonoBehaviour
    {
        void OnGUI()
        {
            CreatorStudioBridge.DrawPresenceOverlay();
        }
    }
}
#endif
