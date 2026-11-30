// Example of using OpenAI SDK for multi-message conversation
// Installation: npm install openai

import OpenAI from 'openai';

const openai = new OpenAI({
    baseURL: 'http://localhost:3264/api',
    apiKey: 'dummy-key', // Not used but required for SDK
});

async function conversationExample() {
    try {
        console.log('Starting conversation with Qwen AI...\n');

        // First user message
        console.log('User: Hello! Tell me about quantum physics in simple words.');

        let completion = await openai.chat.completions.create({
            messages: [
                { role: 'user', content: 'Hello! Tell me about quantum physics in simple words.' }
            ],
            model: 'qwen3.7-plus',
        });

        const assistantResponse1 = completion.choices[0].message.content;
        console.log('\nQwen:', assistantResponse1);

        // Second user message, including previous history
        console.log('\nUser: And how is this related to the theory of relativity?');

        completion = await openai.chat.completions.create({
            messages: [
                { role: 'user', content: 'Hello! Tell me about quantum physics in simple words.' },
                { role: 'assistant', content: assistantResponse1 },
                { role: 'user', content: 'And how is this related to the theory of relativity?' }
            ],
            model: 'qwen3.7-plus',
        });

        const assistantResponse2 = completion.choices[0].message.content;
        console.log('\nQwen:', assistantResponse2);

        // Third user message
        console.log('\nUser: Thanks! Which of these scientists made the greatest contribution to the development of these theories?');

        completion = await openai.chat.completions.create({
            messages: [
                { role: 'user', content: 'Hello! Tell me about quantum physics in simple words.' },
                { role: 'assistant', content: assistantResponse1 },
                { role: 'user', content: 'And how is this related to the theory of relativity?' },
                { role: 'assistant', content: assistantResponse2 },
                { role: 'user', content: 'Thanks! Which of these scientists made the greatest contribution to the development of these theories?' }
            ],
            model: 'qwen3.7-plus',
        });

        console.log('\nQwen:', completion.choices[0].message.content);
        console.log('\nConversation successfully completed.');

    } catch (error) {
        console.error('Error during conversation:', error);
    }
}

// Run
conversationExample();
