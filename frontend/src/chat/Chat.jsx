// src/chat/Chat.jsx
import React, { useState, useEffect } from "react";
import { createWebSocket, sendMessage, reciever } from "../websockets/websocket";
import VoiceInput from "../VoiceInput/VoiceInput";

export default function Chat({ onBatchReady }) {
    const [input, setInput] = useState("");
    const [currentBatch, setCurrentBatch] = useState([]);
    const [statusMessage, setStatusMessage] = useState("");

    useEffect(() => {
        createWebSocket();
        reciever((data) => {
            if (!data || typeof data !== "object") return;

            if (
                (data.type === "sentence" || data.type === "project_item") &&
                data.audio_base64
            ) {
                setStatusMessage("Receiving response...");
                setCurrentBatch((prev) => [...prev, data]);
                return;
            }

            if (data.type === "done" || data.type === "status") {
                setStatusMessage(data.status === "done" || data.type === "done" ? "" : String(data.status || ""));
                return;
            }

            if (data.type === "error") {
                console.error("WebSocket error payload:", data.message || data);
                setStatusMessage(`Error: ${data.message || "Unknown server error"}`);
            }
        });
    }, []);

    // Notify parent whenever currentBatch changes
    useEffect(() => {
        if (onBatchReady) {
            onBatchReady(currentBatch);
        }
    }, [currentBatch, onBatchReady]);

    // Chat.jsx
    const handleSend = (msg) => {
        const toSend = msg ?? input;
        if (!toSend.trim()) return;
        console.log("input trimmed")
        setCurrentBatch([]); // clear before new request
        console.log("cleared batch")
        onBatchReady([]);    // clear in parent too
        console.log("clear in parent too")
        sendMessage({ text: toSend });
        console.log("message sent")
        setInput("");
    };
    const handleKeyDown = (e) => {
        if (e.key === "Enter") {
            e.preventDefault(); // prevent newline if it's a textarea
            handleSend();
        }
    };


    return (
        <div>
            <VoiceInput setChatInput={setInput} handleSend={handleSend} />
            <input style={{margin:"auto", marginTop:"50px", display:"block"}}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                placeholder="Type your message..."
                onKeyDown={handleKeyDown}
            />
            <button style={{display:"block", margin:"auto"}} onClick={() => handleSend(input)}>Send</button>
            {statusMessage && (
                <p style={{ textAlign: "center", fontSize: "12px", color: "#555", marginTop: "8px" }}>
                    {statusMessage}
                </p>
            )}
        </div>
    );
}