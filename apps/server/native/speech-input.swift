import Foundation
import Speech

guard CommandLine.arguments.count >= 2 else { exit(2) }
let wavPath = CommandLine.arguments[1]
guard FileManager.default.fileExists(atPath: wavPath) else { exit(2) }
guard SFSpeechRecognizer.authorizationStatus() == .authorized else { exit(4) }
guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer(),
      recognizer.isAvailable else { exit(4) }

let request = SFSpeechURLRecognitionRequest(url: URL(fileURLWithPath: wavPath))
request.shouldReportPartialResults = false
if recognizer.supportsOnDeviceRecognition {
    request.requiresOnDeviceRecognition = true
}

var finished = false
var transcriptText = ""
var failed = false

let task = recognizer.recognitionTask(with: request) { result, error in
    if let result = result, result.isFinal {
        transcriptText = result.bestTranscription.formattedString
        finished = true
    } else if error != nil {
        failed = true
        finished = true
    }
}

let deadline = Date().addingTimeInterval(15.0)
while !finished && Date() < deadline {
    RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
}
if !finished {
    task.cancel()
    exit(5)
}
if failed {
    exit(5)
}
let trimmed = transcriptText.trimmingCharacters(in: .whitespacesAndNewlines)
guard !trimmed.isEmpty else { exit(3) }
FileHandle.standardOutput.write(Data(trimmed.prefix(12000).utf8))
