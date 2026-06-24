import { ContactRound, Plus, Settings, Trash2 } from "lucide-react";

import type { ProjectSummary } from "../../../shared/types";

interface ProjectRailProps {
  projects: ProjectSummary[];
  onOpenCreateProject: () => void;
  onOpenAgentDirectory: () => void;
  onSelectProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => void;
}

export function ProjectRail({ onDeleteProject, onOpenAgentDirectory, onOpenCreateProject, onSelectProject, projects }: ProjectRailProps) {
  return (
    <nav className="project-rail" aria-label="Projects">
      <div className="project-rail-items">
        {projects.map((project) => (
          <div className="project-rail-item" key={project.id}>
            <button
              aria-label={project.name}
              className={`project-icon ${project.active ? "active" : ""}`}
              onClick={() => onSelectProject(project.id)}
              type="button"
            >
              {project.label}
            </button>
            <button
              aria-label={`Delete ${project.name}`}
              className="project-delete-button"
              onClick={() => onDeleteProject(project.id)}
              type="button"
            >
              <Trash2 size={12} />
            </button>
          </div>
        ))}
        <button aria-label="Create project" className="rail-icon-button" onClick={onOpenCreateProject} type="button">
          <Plus size={19} />
        </button>
        <button aria-label="Agent Directory" className="rail-icon-button" onClick={onOpenAgentDirectory} type="button">
          <ContactRound size={18} />
        </button>
      </div>
      <button aria-label="Settings" className="rail-icon-button" type="button">
        <Settings size={18} />
      </button>
    </nav>
  );
}
