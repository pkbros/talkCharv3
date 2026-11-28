# AVNI v2 Architecture

## Part 1: The Engine Decision (Unity)
For AVNI v2, the frontend React application will be entirely replaced by **Unity**. 

**Why Unity?**
React is a UI framework and struggles with complex 60fps game loops, bone targeting, and animation blending. Unity provides an industry-standard Animation Controller out-of-the-box. 

**Cost & Tools (100% Free)**
All the required tools and plugins to build this in Unity are completely free:
*   **Unity Engine itself:** Free for individuals/small teams earning under $200k/yr.
*   **WebSocket Communication:** Built-in `System.Net.WebSockets` (C# standard) to talk to the Python backend.
*   **Avatars:** Ready Player Me SDK (Free) or VRM SDK (Free open-source).
*   **Procedural Animation (IK):** Unity's built-in "Animation Rigging" package (Free).
*   **Lip Sync:** Oculus LipSync plugin (Free) or custom viseme mapping scripts.
*   **State Machine:** Unity's built-in `Animator` (Free).

---

## Part 2: Semantic Animation Matching

### The Problem: Action Overload
In v1, the LLM is forced to select an exact pose from a hardcoded list (e.g., `["idle", "wave", "shrug"]`). As the project scales to hundreds of animations (e.g., `face_palm`, `scratch_head`, `point_left`), putting all these options into the LLM's system prompt causes critical issues:
1. **Prompt Bloat:** Destroys the context window and increases API costs.
2. **High Latency:** Slower generation times.
3. **Fragility:** If the LLM hallucinates a pose name, the Unity frontend breaks.

### The Solution: Semantic Matching
Instead of the LLM knowing the exact animation filenames, we decouple the **Intent** (LLM) from the **Execution** (Unity/Backend).

The LLM describes the physical action in plain English, and the Python backend uses a fast Embedding/Semantic Search model to find the closest matching animation in the database before sending the payload to Unity.

### System Flow

#### 1. The Animation Database (Python Backend)
We maintain a dictionary mapping Unity Animation State names to natural language descriptions. On server startup, these descriptions are converted into mathematical vectors (embeddings) using a lightweight model like `SentenceTransformers`.

```python
ANIMATIONS_DB = {
    "anim_001_shrug": "lifts shoulders to say I don't know",
    "anim_042_facepalm": "puts hand on face in embarrassment or frustration",
    "anim_105_point_cam": "points finger directly at the user"
}
```

#### 2. The LLM Prompt (The Director)
The system prompt simply instructs the LLM to output a short description of the intended body language.

**LLM JSON Output:**
```json
{
  "text": "Oh my gosh, I am so sorry, I totally blanked!",
  "gesture_idea": "covers face in shame"
}
```

#### 3. The Semantic Engine (The Translator)
The backend converts the `gesture_idea` into a vector and mathematically compares it against the database vectors using Cosine Similarity.

*   **Input:** `"covers face in shame"`
*   **Math:** Matches closest to `"puts hand on face in embarrassment or frustration"`.
*   **Output:** `anim_042_facepalm` (Score: 0.92)

#### 4. The Unity Execution (The Actor)
Unity receives the precise animation ID via WebSocket and triggers the transition seamlessly using its Animator component.

**Final WebSocket Payload:**
```json
{
  "text": "Oh my gosh, I am so sorry, I totally blanked!",
  "animation_to_play": "anim_042_facepalm"
}
```

### Core Benefits
*   **Zero Prompt Bloat:** The LLM prompt size remains constant, whether you have 10 animations or 10,000.
*   **Resilience:** The system cannot crash from hallucinated pose names. 
*   **Scalability:** Adding new animations requires zero prompt engineering. Just add the animation in Unity and add its description to the Python dictionary.
