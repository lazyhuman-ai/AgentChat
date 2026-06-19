import { Plus, Settings } from "lucide-react";

import type { ProjectSummary } from "../../../shared/types";

interface ProjectRailProps {
  projects: ProjectSummary[];
  onOpenCreateProject: () => void;
  onSelectProject: (projectId: string) => void;
}

export function ProjectRail({ onOpenCreateProject, onSelectProject, projects }: ProjectRailProps) {
  return (
    <nav className="project-rail" aria-label="Projects">
      <div className="project-rail-items">
        {projects.map((project) => (
          <button
            aria-label={project.id}
            className={`project-icon ${project.active ? "active" : ""}`}
            key={project.id}
            onClick={() => onSelectProject(project.id)}
            type="button"
          >
            {project.label}
          </button>
        ))}
        <button aria-label="Create project" className="rail-icon-button" onClick={onOpenCreateProject} type="button">
          <Plus size={19} />
        </button>
      </div>
      <button aria-label="Settings" className="rail-icon-button" type="button">
        <Settings size={18} />
      </button>
    </nav>
  );
}
