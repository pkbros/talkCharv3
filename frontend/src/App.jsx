// src/App.jsx
import React, { useState } from "react";
import Chat from "./chat/Chat";
import Player from "./renderer/Player";
// import Character from "./Character/Character";
import Character2 from "./Character2/Character2";


export default function App() {
  const [batch, setBatch] = useState([]);
  const [viseme, setViseme] = useState("sil");
  const [emotion, setEmotion] = useState("neutral");
  const [pose, setPose] = useState("default");
  const [character, setCharacter] = useState("normal");

  return (
    <div style={{display: "flex", width: '100%', height: '100vh'}}>
      <div style={{ width: "30%"}}>
      <Chat onBatchReady={setBatch} />
      <Player batch={batch} viseme={viseme} setViseme={setViseme} emotion={emotion} setEmotion={setEmotion} pose={pose} setPose={setPose} character={character} setCharacter={setCharacter}/>
      </div>
      <div style={{backgroundColor: "#bf9595", width: "70%",height: "100vh"}}>
        {/* <Character  viseme={viseme} pose={pose} emotion={emotion}/> */}
        <Character2 viseme={viseme} pose={pose} emotion={emotion} character={character}/>
      </div>
    </div>
  );
}