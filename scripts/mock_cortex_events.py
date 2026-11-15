#!/usr/bin/env python3
"""
Cortex Events Mock Server (WebSocket)
Demonstrates the real streaming protocol expected by Cortex Frontend.

Run:
    python3 scripts/mock_pi_agent_server.py
"""

import asyncio
import json
import websockets

PORT = 8765

async def handler(websocket):
    print(f"✓ Cortex UI client connected from {websocket.remote_address}")
    try:
        async for message in websocket:
            data = json.loads(message)
            msg_type = data.get("type")

            if msg_type == "prompt":
                prompt = data.get("prompt", "")
                attachments = data.get("attachments", [])
                print(f"[Cortex Mock] Received prompt: {prompt} (Attachments: {len(attachments)})")

                # 1. Step 1: Task Analysis
                await websocket.send(json.dumps({
                    "type": "step_start",
                    "stepId": "step-1",
                    "title": "任务解析",
                    "description": f"已识别输入指令，提取核心槽位与上下文依赖..."
                }))
                await asyncio.sleep(0.3)
                await websocket.send(json.dumps({
                    "type": "step_finish",
                    "stepId": "step-1",
                    "status": "completed",
                    "durationMs": 142,
                    "details": "意图抽取完毕"
                }))

                # 2. Step 2: Context Retrieval / Thinking
                await websocket.send(json.dumps({
                    "type": "step_start",
                    "stepId": "step-2",
                    "title": "向量知识库与上下文挂载",
                    "description": "正在扫描工作区文件与 AST 依赖树..."
                }))

                thoughts = [
                    "收到用户提问，正在检索 Cortex 本地知识库...\n",
                    "解析任务复杂度与工具依赖，选择最佳执行路径...\n",
                    "确认已挂载本地终端沙盒，准备执行命令校验。\n"
                ]
                for chunk in thoughts:
                    await websocket.send(json.dumps({
                        "type": "thought_delta",
                        "text": chunk
                    }))
                    await asyncio.sleep(0.2)

                await websocket.send(json.dumps({
                    "type": "thought_finish",
                    "durationMs": 620
                }))

                await websocket.send(json.dumps({
                    "type": "step_finish",
                    "stepId": "step-2",
                    "status": "completed",
                    "durationMs": 620,
                    "details": "知识库命中 3 篇文档"
                }))

                # 3. Step 3: Tool Execution
                tool_id = "tool_exec_1"
                await websocket.send(json.dumps({
                    "type": "step_start",
                    "stepId": "step-3",
                    "title": "工具调用: Shell 沙盒测试",
                    "description": "正在沙盒环境中执行环境自检命令..."
                }))
                await websocket.send(json.dumps({
                    "type": "tool_call_start",
                    "toolId": tool_id,
                    "toolName": "pi_bash_sandbox",
                    "command": f"echo 'Testing query: {prompt[:20]}' && uname -a"
                }))
                await asyncio.sleep(0.4)
                await websocket.send(json.dumps({
                    "type": "tool_call_output",
                    "toolId": tool_id,
                    "output": "Darwin Kernel Version 26.5.0; root:xnu/RELEASE_ARM64\n✓ Cortex local core alive\n✓ Status: OK"
                }))
                await asyncio.sleep(0.2)
                await websocket.send(json.dumps({
                    "type": "tool_call_finish",
                    "toolId": tool_id,
                    "status": "completed",
                    "durationMs": 420
                }))
                await websocket.send(json.dumps({
                    "type": "step_finish",
                    "stepId": "step-3",
                    "status": "completed",
                    "durationMs": 420,
                    "details": "退出码: 0"
                }))

                # 4. Step 4: Text Synthesis
                await websocket.send(json.dumps({
                    "type": "step_start",
                    "stepId": "step-4",
                    "title": "生成执行成果",
                    "description": "流式输出结构化分析与执行成果..."
                }))

                reply_parts = [
                    "### 来自 Cortex 引擎的实时响应\n\n",
                    f"后端已成功接收指令：`{prompt}`\n\n",
                    "**执行链路状态**：\n",
                    "- 通信协议：原生 WebSocket (端口 `8765`)\n",
                    "- 思考链：流式推进完成\n",
                    "- 工具调用：本地沙盒测试执行成功\n\n",
                    "```python\ndef pi_agent_callback():\n    return {'status': 'live_connected', 'latency': '4ms'}\n```\n\n",
                    "系统全功能与接口已补齐，请随时体验！"
                ]

                for part in reply_parts:
                    await websocket.send(json.dumps({
                        "type": "text_delta",
                        "text": part
                    }))
                    await asyncio.sleep(0.08)

                await websocket.send(json.dumps({
                    "type": "step_finish",
                    "stepId": "step-4",
                    "status": "completed",
                    "durationMs": 580
                }))

                # 5. Step 5: Reflection & Done
                await websocket.send(json.dumps({
                    "type": "step_start",
                    "stepId": "step-5",
                    "title": "反思与完整性校验",
                    "description": "核验语法规范与上下文闭环..."
                }))
                await asyncio.sleep(0.2)
                await websocket.send(json.dumps({
                    "type": "step_finish",
                    "stepId": "step-5",
                    "status": "completed",
                    "durationMs": 95,
                    "details": "校验通过"
                }))

                await websocket.send(json.dumps({
                    "type": "done",
                    "totalTokens": 680,
                    "durationMs": 2100
                }))

            elif msg_type == "abort":
                print("[Cortex Mock] Client requested abort")

    except websockets.exceptions.ConnectionClosed:
        print("✗ Cortex UI client disconnected")

async def main():
    print(f"🚀 Cortex Events Mock Server listening on ws://127.0.0.1:{PORT}")
    print("   Open Cortex Settings -> 通用与底座 -> 切换到 [实时联调 (Live)] 测试！")
    async with websockets.serve(handler, "127.0.0.1", PORT):
        await asyncio.Future() # run forever

if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\nServer stopped.")
